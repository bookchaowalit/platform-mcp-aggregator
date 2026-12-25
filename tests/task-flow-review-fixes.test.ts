import assert from "node:assert/strict";
import { test } from "node:test";
import { getTaskFlow, type FlowDeps, type FlowTask } from "../src/task-flow.js";

// Regression tests for the review findings on get_task_flow (task #677). Rounds 1-5 are kept; round 6 removed the
// observations snapshot, so the cases that only the snapshot could state are now run-record fixtures.
const NOW = "2026-12-25T10:00:00.000Z";
const PR = "https://github.com/example/site/pull/9";
const RUN_SCHEMA = "solo-empire.agent-run.v1";
const RECORDS = "/hub/run_records.py";
const SESSION = "11111111-2222-3333-4444-555555555555";
const task = (id: number, status = "todo", tags = ["agent:claude"]): FlowTask => ({ id, title: `task ${id}`, status, tags, updated_at: null });
const OPEN = { state: "OPEN", ci: "passed", failing: [], review: "", head: "abc", checked: 1798166000 };

/** One run record as the hub's `run_records.py list --json` writes it (only the fields the reader uses). */
function run(over: Record<string, unknown>) {
    return {
        run_id: "wsl-20261225t010000-1-aaaa", schema: RUN_SCHEMA, key: "example/site@agents/task-t5", kind: "targeted", task: "",
        task_number: 5, branch: "agents/task-t5", state: "working", outcome: null, phase: "working", created: 1798165000,
        updated: 1798165100, last_activity: 1798165090, remote: { available: true, session_id: SESSION, url: "https://claude.ai/code/session_x" },
        pr: null, pr_now: null, detail: "", state_note: "", ...over,
    };
}
const runList = (runs: Array<Record<string, unknown>>) => JSON.stringify({ schema: RUN_SCHEMA, host: "wsl", runs });
const readsRuns = (runs: Array<Record<string, unknown>>, listTasks: () => Promise<FlowTask[]>, more: FlowDeps = {}): FlowDeps => ({
    env: { SOLO_AGENT_RUN_RECORDS: RECORDS }, exists: () => true, now: () => new Date(NOW), listTasks,
    exec: async () => runList(runs), ...more,
});
const stage = (row: { stages?: Array<{ stage: string; state: string; blocker: string; evidence: Array<{ label: string; ref: string }>; earlier_run?: string | null }> }, name: string) =>
    row.stages!.find((s) => s.stage === name)!;

test("finding 1: run records are read with their own schema; the newest run of a task decides", async () => {
    const calls: string[][] = [];
    const runs = [
        run({ run_id: "r-old", state: "failed", outcome: "cannot", phase: "ended", detail: "the agent changed nothing", created: 1798160000 }),
        run({ run_id: "r-new", state: "working", created: 1798165000 }),
        run({ run_id: "r-fix", kind: "fix", task_number: null, branch: "agents/task-t8", state: "waiting_review", pr: PR,
            pr_now: { ...OPEN, review: "REVIEW_REQUIRED" }, created: 1798166000 }),
        run({ run_id: "r-roadmap", task_number: null, task: "dp-t4", branch: "agents/task-dp-t4", state: "failed", created: 1798167000 }),
    ];
    const d = readsRuns(runs, async () => [task(5, "in_progress")], {
        env: { SOLO_AGENT_RUN_RECORDS: RECORDS, PYTHON: "python3" },
        exec: async (file, args) => { calls.push([file, ...args]); return runList(runs); },
    });
    const five = await getTaskFlow({ task: 5 }, d);
    assert.deepEqual(calls, [["python3", RECORDS, "list", "--json", "--days", "7"]]);
    assert.equal(five.sources.loop_runs.available, true);
    // The run that was started last is the one that decides; the failed run before it is superseded.
    assert.deepEqual([five.tasks[0].state, five.tasks[0].stage, five.tasks[0].run_id, five.tasks[0].session_id], ["running", "session", "r-new", SESSION]);
    // A fix run names its task by its branch; its pull request, CI and the review it waits for are read.
    const eight = (await getTaskFlow({ task: 8 }, d)).tasks[0];
    assert.deepEqual([eight.state, eight.stage, eight.run_id, eight.pr], ["waiting", "review", "r-fix", PR]);
    assert.equal(stage(eight, "ci").state, "complete");
    // A roadmap run names no owner task: it is not in the list.
    const listed = await getTaskFlow({}, d);
    assert.deepEqual(listed.tasks.map((t) => t.task), [8, 5]);
    assert.deepEqual((await getTaskFlow({ run_id: "r-fix" }, d)).tasks.map((t) => t.task), [8]);
});

test("finding 1: a run record that says unknown stays unknown, and another schema is not read", async () => {
    const d = readsRuns([run({ task_number: 6, state: "unknown", state_note: "its job is gone without an outcome" })], async () => [task(6, "in_progress")]);
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.equal(stage(six, "start").state, "unknown");
    const other: FlowDeps = { ...d, exec: async () => JSON.stringify({ schema: "other", runs: [] }) };
    const got = await getTaskFlow({}, other);
    assert.equal(got.sources.loop_runs.available, false);
    assert.match(got.sources.loop_runs.reason, /solo-empire\.agent-run\.v1/);
});

test("finding 2: an already running loop run is a running start, not a completed one", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(11, "in_progress")],
        askRunner: async () => ({ outcome: "already_running", blocker: "", run: {} }),
    };
    const got = (await getTaskFlow({ task: 11 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage], ["running", "start"]);
    assert.equal(stage(got, "start").state, "running");
});

test("finding 3 (rule 3): a blocked task keeps the pull request link; the state is unknown until a source says closed", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(12, "in_progress")],
        askRunner: async () => ({ outcome: "blocked", blocker: "its pull request was closed without merging", run: { pr: PR } }),
    };
    const got = (await getTaskFlow({ task: 12 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage, got.pr], ["waiting", "start", PR]);
    assert.equal(stage(got, "pull_request").state, "unknown");
});

test("finding 4: only a stage whose own record says the owner must act is in the owner queue", async () => {
    const tasks = [21, 22, 23, 24].map((n) => task(n));
    const d = readsRuns([
        // A failed loop run: the next run tries again, the owner is not asked.
        run({ task_number: 21, run_id: "r-21", state: "failed", phase: "ended", detail: "the agent crashed" }),
        // CI failed on the open pull request: the fix job or the next run acts.
        run({ task_number: 22, run_id: "r-22", state: "waiting_ci", phase: "ended", pr: PR, pr_now: { ...OPEN, ci: "failing", failing: ["test"] } }),
        // A stalled session is the owner's to restart.
        run({ task_number: 23, run_id: "r-23", state: "stale", phase: "working", state_note: "its job is alive, but no activity was seen for 25 min" }),
        // A review that changes are asked for: the fix job acts.
        run({ task_number: 24, run_id: "r-24", state: "waiting_review", phase: "ended", pr: PR, pr_now: { ...OPEN, review: "CHANGES_REQUESTED" } }),
    ], async () => tasks);
    const got = await getTaskFlow({}, d);
    assert.deepEqual(got.summary.waiting_on_owner, [23]);
    assert.deepEqual(got.tasks.map((t): [number, boolean] => [t.task, t.waiting_on_owner]).sort((a, b) => a[0] - b[0]), [[21, false], [22, false], [23, true], [24, false]]);
});

test("finding 5: prerequisites of a task the Tasks API does not know are unknown, not a stale record", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: RECORDS }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(7), task(8)], exec: async () => runList([]),
        lookupTasks: async (numbers) => numbers.map((n) => (n === 7
            ? { number: 7, found: false, blocked_by: [], blocked_reasons: [] }
            : { number: n, found: true, blocked_by: [], blocked_reasons: [] })),
    };
    const seven = await getTaskFlow({ task: 7 }, d);
    assert.equal(stage(seven.tasks[0], "prerequisites").state, "unknown");
    assert.equal(seven.sources.prerequisites.available, false);
    // The Tasks API knows task 8 and says it waits for nothing: that answer is used.
    const eight = await getTaskFlow({ task: 8 }, d);
    assert.equal(stage(eight.tasks[0], "prerequisites").state, "complete");
});

test("rule 1: the newest run of a task is the one source: an older attempt's pull request, CI or fix is not carried over", async () => {
    const d = readsRuns([
        run({ run_id: "r-new5", task_number: 5, state: "working", created: 1798165000 }),
        run({ run_id: "r-old5", task_number: 5, state: "waiting_ci", phase: "ended", pr: PR, pr_now: { ...OPEN, ci: "failing", failing: ["test"] }, created: 1798100000 }),
        run({ run_id: "r-new6", task_number: 6, state: "working", created: 1798165000 }),
        run({ run_id: "r-old6", task_number: 6, state: "waiting_review", phase: "ended", pr: PR, pr_now: { ...OPEN, review: "REVIEW_REQUIRED" }, created: 1798100000 }),
    ], async () => [task(5, "in_progress"), task(6, "in_progress")]);
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.deepEqual([five.state, five.stage, five.pr, five.run_id], ["running", "session", null, "r-new5"]);
    assert.equal(stage(five, "ci").state, "unknown");
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.equal(six.pr, null);
    assert.equal(stage(six, "review").state, "unknown");
});

test("rule 2: a task without a run record has its run stages unknown with the window as reason, never ready; a record with no pull request leaves those stages unknown", async () => {
    const d = readsRuns([run({ task_number: 5, state: "working" })], async () => [task(5, "in_progress"), task(6, "todo")]);
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    // An absent record is a window, not a proof: the run stages are unknown, with the window as their reason.
    for (const name of ["start", "session", "pull_request", "ci", "review"]) {
        assert.equal(stage(six, name).state, "unknown", name);
    }
    // Prerequisites were not read (no lookup here): the task is not ready, and its start is not_started, not unknown.
    assert.notEqual(six.state, "ready");
    // A task with a run record that has no pull request or CI: those stages are unknown, never not_started.
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.equal(stage(five, "ci").state, "unknown");
    assert.equal(stage(five, "pull_request").state, "unknown");
});

test("rule 4: a session stage exists only with a native link or id; queued and headless runs say why", async () => {
    const d = readsRuns([
        run({ task_number: 5, state: "queued", phase: "queued", remote: { available: false, why: "the session has given no claude.ai link yet" } }),
        run({ task_number: 6, state: "working", phase: "working", remote: { available: false, why: "headless run: no session" } }),
        run({ task_number: 7, state: "working", phase: "working" }),
    ], async () => [task(5, "in_progress"), task(6, "in_progress"), task(7, "in_progress")]);
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.deepEqual([stage(five, "session").state, stage(five, "session").blocker], ["unknown", "the session has given no claude.ai link yet"]);
    assert.equal(five.session_id, null);
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.deepEqual([stage(six, "session").state, stage(six, "session").blocker], ["unknown", "headless run: no session"]);
    // A native working session is running by its phase.
    const seven = (await getTaskFlow({ task: 7 }, d)).tasks[0];
    assert.equal(stage(seven, "session").state, "running");
});

test("rule 5: the review is GitHub's review decision: changes requested fails, approved completes, review required waits", async () => {
    const pr = (review: string) => ({ ...OPEN, review });
    const d = readsRuns([
        run({ task_number: 9, state: "waiting_review", pr: PR, pr_now: pr("CHANGES_REQUESTED") }),
        run({ task_number: 10, state: "waiting_review", pr: PR, pr_now: pr("REVIEW_REQUIRED") }),
        run({ task_number: 11, state: "complete", phase: "ended", pr: PR, pr_now: { ...pr("APPROVED"), state: "MERGED" } }),
        // The hub waits for review but GitHub's answer is empty: the wait stands (round 6).
        run({ task_number: 12, state: "waiting_review", pr: PR, pr_now: pr("") }),
    ], async () => [9, 10, 11, 12].map((n) => task(n, "in_progress")));
    const review = async (n: number) => {
        const row = (await getTaskFlow({ task: n }, d)).tasks[0];
        return [stage(row, "review").state, row.pr];
    };
    assert.deepEqual(await review(9), ["failed", PR]);
    assert.deepEqual(await review(10), ["waiting", PR]);
    assert.deepEqual(await review(11), ["complete", PR]);
    assert.deepEqual(await review(12), ["waiting", PR]);
});

test("rule 3 (explicit): a pull request the run record says is CLOSED is a failed pull request", async () => {
    const d = readsRuns([run({ task_number: 13, state: "failed", phase: "ended", pr: PR,
        pr_now: { state: "CLOSED", ci: "none", failing: [], review: "", head: "abc", checked: 1798166000 } })], async () => [task(13, "in_progress")]);
    const row = (await getTaskFlow({ task: 13 }, d)).tasks[0];
    assert.equal(stage(row, "pull_request").state, "failed");
    assert.equal(row.pr, PR);
});

test("first unknown: a stage with no data (prerequisites) does not hide a known later one that is running", async () => {
    const d = readsRuns([
        run({ task_number: 14, state: "unknown", state_note: "its job is gone without an outcome" }),
        run({ task_number: 15, state: "working", phase: "working" }),
    ], async () => [task(14, "in_progress"), task(15, "in_progress")]);
    // Prerequisites have no source here: "no data". The start is unknown with a reason, which is the stage that says more.
    const fourteen = (await getTaskFlow({ task: 14 }, d)).tasks[0];
    assert.equal(fourteen.stage, "start");
    const fifteen = (await getTaskFlow({ task: 15 }, d)).tasks[0];
    assert.deepEqual([fifteen.state, fifteen.stage], ["running", "session"]);
});

test("point 1: a working headless run is a running start; its session stays unknown with the record's why", async () => {
    const d = readsRuns([
        run({ task_number: 20, state: "working", phase: "working", remote: { available: false, why: "headless run: no session" } }),
        run({ task_number: 21, state: "failed", phase: "ended", detail: "the agent changed nothing", remote: { available: false, why: "headless run: no session" } }),
    ], async () => [task(20, "in_progress"), task(21, "in_progress")]);
    const twenty = (await getTaskFlow({ task: 20 }, d)).tasks[0];
    assert.deepEqual([twenty.state, twenty.stage], ["running", "start"]);
    assert.deepEqual([stage(twenty, "session").state, stage(twenty, "session").blocker], ["unknown", "headless run: no session"]);
    // A run whose phase has ended is not running.
    const twentyOne = (await getTaskFlow({ task: 21 }, d)).tasks[0];
    assert.notEqual(stage(twentyOne, "start").state, "running");
});

test("point 2: a merged pull request is a completed merge only when the hub says the run is complete", async () => {
    const merged = { ...OPEN, state: "MERGED" };
    const d = readsRuns([
        run({ task_number: 22, state: "unknown", state_note: "the pushed commit is not in the merged pull request", pr: PR, pr_now: merged }),
        run({ task_number: 28, state: "complete", phase: "ended", pr: PR, pr_now: merged, commit: "abc" }),
    ], async () => [task(22, "in_progress"), task(28, "in_progress")]);
    const twentyTwo = (await getTaskFlow({ task: 22 }, d)).tasks[0];
    assert.deepEqual([stage(twentyTwo, "merge").state, stage(twentyTwo, "merge").blocker, twentyTwo.pr],
        ["unknown", "the pushed commit is not in the merged pull request", PR]);
    // Guard: a run the hub calls complete has a completed merge.
    const twentyEight = (await getTaskFlow({ task: 28 }, d)).tasks[0];
    assert.equal(stage(twentyEight, "merge").state, "complete");
});

test("point 3: an unknown run record stays unknown: it does not borrow another run's pull request state", async () => {
    const d = readsRuns([
        run({ run_id: "r23", task_number: 23, state: "unknown", state_note: "its job is gone", pr: PR }),
        run({ run_id: "r24", task_number: 24, state: "complete", phase: "ended", pr: PR,
            pr_now: { state: "MERGED", ci: "passed", failing: [], review: "", head: "abc", checked: 1798166000 }, commit: "abc" }),
    ], async () => [task(23, "in_progress"), task(24, "in_progress")]);
    const twentyThree = (await getTaskFlow({ task: 23 }, d)).tasks[0];
    assert.deepEqual([stage(twentyThree, "start").state, stage(twentyThree, "pull_request").state, twentyThree.pr], ["unknown", "unknown", PR]);
    const twentyFour = (await getTaskFlow({ task: 24 }, d)).tasks[0];
    assert.equal(stage(twentyFour, "merge").state, "complete");
});

test("point 4: a runner's waiting_pr is a waiting start with its blocker and the pull request link", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(25, "in_progress")],
        askRunner: async () => ({ outcome: "waiting_pr", blocker: "the pull request waits for checks", run: { pr: PR } }),
    };
    const got = (await getTaskFlow({ task: 25 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage, got.blocker, got.pr], ["waiting", "start", "the pull request waits for checks", PR]);
});

test("point 5: a failed CI without an owner stage is the CI's, and is not in the owner queue", async () => {
    const d = readsRuns([
        run({ task_number: 26, run_id: "r26", state: "waiting_ci", phase: "ended", pr: PR, pr_now: { ...OPEN, ci: "failing", failing: ["test"] } }),
    ], async () => [task(26, "in_progress")]);
    const row = (await getTaskFlow({ task: 26 }, d)).tasks[0];
    assert.deepEqual([row.state, row.stage, row.waiting_on_owner, row.blocker], ["failed", "ci", false, "failing checks: test"]);
});

test("point A (guard): a merged pull request is not overruled by a failed CI of the same run", async () => {
    const d = readsRuns([
        run({ task_number: 31, state: "complete", phase: "ended", pr: PR, commit: "abc",
            pr_now: { state: "MERGED", ci: "failing", failing: ["test"], review: "", head: "abc", checked: 1798166000 } }),
    ], async () => [task(31, "in_progress")]);
    const got = (await getTaskFlow({ task: 31 }, d)).tasks[0];
    assert.notEqual(got.state, "failed");
    assert.equal(stage(got, "merge").state, "complete");
});

test("point B: a waiting_ci run without pr_now keeps its CI wait, with the hub's words and the pull request link", async () => {
    const d = readsRuns([run({ task_number: 32, state: "waiting_ci", pr: PR, state_note: "checks are running on its pull request" })],
        async () => [task(32, "in_progress")]);
    const got = (await getTaskFlow({ task: 32 }, d)).tasks[0];
    const ci = stage(got, "ci");
    assert.deepEqual([got.state, got.stage, ci.state, ci.blocker], ["waiting", "ci", "waiting", "checks are running on its pull request"]);
    assert.ok(ci.evidence.some((e: { ref: string }) => e.ref === PR));
});

test("point B: a waiting_review run without pr_now keeps its review wait, with the hub's words", async () => {
    const d = readsRuns([run({ task_number: 33, state: "waiting_review", pr: PR, state_note: "its checks passed; it waits for review and merge" })],
        async () => [task(33, "in_progress")]);
    const got = (await getTaskFlow({ task: 33 }, d)).tasks[0];
    assert.deepEqual([stage(got, "review").state, stage(got, "review").blocker], ["waiting", "its checks passed; it waits for review and merge"]);
});

test("point B (regression, round 6): a live run is a running start in any phase, checking and pushing included", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
        ["working, checking", { state: "working", phase: "checking", state_note: "the agent's turn is over; the job checks and pushes" }],
        ["starting, checking", { state: "starting", phase: "checking" }],
        ["stale, checking", { state: "stale", phase: "checking", state_note: "its job is alive, but no activity was seen for 25 min" }],
    ];
    for (const [name, over] of cases) {
        const d = readsRuns([run({ task_number: 34, ...over })], async () => [task(34, "in_progress")]);
        const got = (await getTaskFlow({ task: 34 }, d)).tasks[0];
        assert.equal(stage(got, "start").state, "running", name);
    }
});

test("point C (regression, round 6): an empty or unknown pr_now never erases the wait the hub's state names", async () => {
    // waiting_ci with no CI answer from GitHub: CI is still pending, with the hub's words and the link.
    for (const ci of ["", "none", "BOGUS"]) {
        const d = readsRuns([run({ task_number: 35, state: "waiting_ci", phase: "ended", pr: PR, state_note: "checks are running on its pull request",
            pr_now: { ...OPEN, ci, review: "" } })], async () => [task(35, "in_progress")]);
        const got = (await getTaskFlow({ task: 35 }, d)).tasks[0];
        assert.deepEqual([stage(got, "ci").state, got.state, got.stage], ["waiting", "waiting", "ci"], `ci ${JSON.stringify(ci)}`);
        assert.equal(stage(got, "ci").blocker, "checks are running on its pull request");
    }
    // waiting_review with an empty or unknown review decision: the review is still waited for.
    for (const review of ["", "BOGUS"]) {
        const d = readsRuns([run({ task_number: 36, state: "waiting_review", phase: "ended", pr: PR, state_note: "its checks passed; it waits for review and merge",
            pr_now: { ...OPEN, review } })], async () => [task(36, "in_progress")]);
        const got = (await getTaskFlow({ task: 36 }, d)).tasks[0];
        assert.deepEqual([stage(got, "review").state, stage(got, "review").blocker, got.state, got.stage],
            ["waiting", "its checks passed; it waits for review and merge", "waiting", "review"], `review ${JSON.stringify(review)}`);
    }
});

test("point C: the run_id filter matches any run id the task's chosen run carries (its loop run, its fix run and its session)", async () => {
    const d = readsRuns([
        run({ task_number: 37, run_id: "r37", state: "working", phase: "working" }),
        run({ kind: "fix", task_number: null, branch: "agents/task-t38", run_id: "r38-fix", state: "queued", phase: "queued" }),
    ], async () => [task(37, "in_progress"), task(38, "in_progress")]);
    assert.deepEqual((await getTaskFlow({ run_id: "r37" }, d)).tasks.map((t) => t.task), [37]);
    assert.deepEqual((await getTaskFlow({ run_id: "r38-fix" }, d)).tasks.map((t) => t.task), [38]);
});

test("point D: a native session is any of remote.session, remote.session_id or remote.url; the identifier is session_id, else session", async () => {
    const d = readsRuns([
        run({ task_number: 41, state: "working", phase: "working", remote: { available: true, session: "abc123" } }),
        run({ task_number: 42, state: "working", phase: "working", remote: { available: true, session_id: SESSION } }),
    ], async () => [task(41, "in_progress"), task(42, "in_progress")]);
    const fortyOne = (await getTaskFlow({ task: 41 }, d)).tasks[0];
    assert.deepEqual([stage(fortyOne, "session").state, fortyOne.session_id], ["running", "abc123"]);
    const fortyTwo = (await getTaskFlow({ task: 42 }, d)).tasks[0];
    assert.deepEqual([stage(fortyTwo, "session").state, fortyTwo.session_id], ["running", SESSION]);
});

// ---------- round 7 ----------

const isoOf = (sec: number) => new Date(sec * 1000).toISOString();
const CHECKS_RUN = (over: Record<string, unknown>) => run({ task_number: 40, run_id: "r40", state: "waiting_ci", phase: "ended", pr: PR,
    pr_now: { ...OPEN, ci: "running", failing: [], review: "", head: "h", checked: 1798166000 }, state_note: "checks are running on its pull request", ...over });

test("round 7, point 1: owner_decision and the decisions source are in the contract, unknown, and decide nothing", async () => {
    const d = readsRuns([CHECKS_RUN({ task_number: 705, run_id: "r705" })], async () => [task(705, "in_progress")]);
    const got = await getTaskFlow({ task: 705 }, d);
    const row = got.tasks[0];
    const decisionStage = row.stages!.find((x) => x.stage === "owner_decision") as { state: string; applicable: boolean; blocker: string } | undefined;
    assert.deepEqual([decisionStage?.state, decisionStage?.applicable, decisionStage?.blocker],
        ["unknown", false, "no source gives decisions to this server yet"]);
    assert.deepEqual(got.sources.decisions, { available: false, observed_at: null, reason: "no source gives decisions to this server yet" });
    // The stage changes nothing: the CI wait still decides, and the owner is not asked by it.
    assert.deepEqual([row.state, row.stage, row.waiting_on_owner], ["waiting", "ci", false]);
});

test("round 7, point 2: waiting_since is the run's end where a run states it, null otherwise; next_retry is always null", async () => {
    const ended = await getTaskFlow({ task: 40 }, readsRuns([CHECKS_RUN({ ended: 1798166000 })], async () => [task(40, "in_progress")]));
    assert.deepEqual([ended.tasks[0].waiting_since, ended.tasks[0].next_retry], [isoOf(1798166000), null]);
    assert.equal(ended.tasks[0].stages!.find((x) => x.stage === "ci")!.waiting_since, isoOf(1798166000));
    const unstated = await getTaskFlow({ task: 40 }, readsRuns([CHECKS_RUN({})], async () => [task(40, "in_progress")]));
    assert.deepEqual([unstated.tasks[0].waiting_since, unstated.tasks[0].next_retry], [null, null]);
});

test("round 7, point 3: an empty run history never proves ready; not_started is not claimed from an absent record", async () => {
    const d = readsRuns([], async () => [task(41)]);
    const row = (await getTaskFlow({ task: 41 }, d)).tasks[0];
    assert.equal(row.state, "unknown");
    assert.match(stage(row, "start").blocker, /last 7 days, this host only, and at most 500 records/);
    for (const name of ["session", "pull_request", "ci", "review", "merge"]) assert.equal(stage(row, name).state, "unknown", name);
    // Only the runner's dry run saying eligible makes the task ready, and only while it is todo.
    const eligible = await getTaskFlow({ task: 41 }, { ...d, askRunner: async () => ({ outcome: "eligible", blocker: "", run: {} }) });
    assert.deepEqual([eligible.tasks[0].state, eligible.tasks[0].stage], ["ready", "start"]);
    // A task the Tasks API marks done keeps deciding by that status.
    const done = await getTaskFlow({ task: 41 }, { ...d, listTasks: async () => [task(41, "done")] });
    assert.deepEqual([done.tasks[0].state, done.tasks[0].stage], ["complete", null]);
});

test("round 7, point 4: an open pull request with passing CI and an approved review waits at merge, with the hub's words and the link", async () => {
    const d = readsRuns([run({ task_number: 42, run_id: "r42", state: "waiting_review", phase: "ended", pr: PR,
        pr_now: { ...OPEN, ci: "passed", review: "APPROVED" }, state_note: "its checks passed and it is approved; it waits to be merged" })],
    async () => [task(42, "in_progress")]);
    const row = (await getTaskFlow({ task: 42 }, d)).tasks[0];
    const merge = stage(row, "merge");
    assert.deepEqual([merge.state, merge.blocker, merge.evidence], ["waiting", "its checks passed and it is approved; it waits to be merged", [{ label: "pull request", ref: PR }]]);
    assert.deepEqual([row.state, row.stage, row.blocker_source], ["waiting", "merge", "pull_requests"]);
});

test("round 7, point 5: the runner's current answer decides over an ended run's start; the earlier run stays as earlier_run", async () => {
    const ended = (state: string, over: Record<string, unknown> = {}) => run({ task_number: 43, run_id: "r43-old", state, phase: "ended", detail: "the agent changed nothing", ...over });
    const quota = async () => ({ outcome: "quota_exhausted", blocker: "4 tasks today (the limit is 4)", run: {} });
    // An ended failed run, then the runner says the quota is used up: the runner's wait is the start.
    const failedThenWait = await getTaskFlow({ task: 43 }, readsRuns([ended("failed")], async () => [task(43, "in_progress")], { askRunner: quota }));
    const start = failedThenWait.tasks[0];
    assert.deepEqual([start.state, start.stage, start.blocker, start.waiting_on_owner], ["waiting", "start", "4 tasks today (the limit is 4)", false]);
    assert.equal(stage(start, "start").earlier_run, "r43-old");
    // An ended run and an eligible answer: ready, the earlier run kept.
    const eligible = await getTaskFlow({ task: 43 }, readsRuns([ended("failed")], async () => [task(43)],
        { askRunner: async () => ({ outcome: "eligible", blocker: "", run: {} }) }));
    assert.deepEqual([eligible.tasks[0].state, stage(eligible.tasks[0], "start").earlier_run], ["ready", "r43-old"]);
    // A live run decides over the runner: it is not asked and it stays running.
    const live = await getTaskFlow({ task: 43 }, readsRuns([run({ task_number: 43, run_id: "r43-live", state: "working", phase: "working" })],
        async () => [task(43, "in_progress")], { askRunner: quota }));
    assert.deepEqual([live.tasks[0].state, live.tasks[0].stage, stage(live.tasks[0], "start").earlier_run], ["running", "session", null]);
    // An open pull request decides over the runner: the CI wait stands.
    const openPr = await getTaskFlow({ task: 44 }, readsRuns([CHECKS_RUN({ task_number: 44, run_id: "r44" })], async () => [task(44, "in_progress")],
        { askRunner: quota }));
    assert.deepEqual([openPr.tasks[0].state, openPr.tasks[0].stage], ["waiting", "ci"]);
});
