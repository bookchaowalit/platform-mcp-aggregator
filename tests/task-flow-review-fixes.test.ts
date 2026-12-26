import assert from "node:assert/strict";
import { test } from "node:test";
import { getTaskFlow, STATES, type FlowDeps, type FlowTask } from "../src/task-flow.js";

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
const stage = (row: { stages?: Array<{ stage: string; state: string; blocker: string; evidence: Array<{ label: string; ref: string }> }> }, name: string) =>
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
        // "stale, checking" is no longer a running start: round 9 point 1 (see the test of that point).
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

const NO_FACTS = "the hub's task flow facts are not set up for this server (SOLO_TASK_FLOW_FACTS)";
test("round 7, point 1: owner_decision and the decisions source are in the contract, and without the hub's facts unknown, deciding nothing", async () => {
    const d = readsRuns([CHECKS_RUN({ task_number: 705, run_id: "r705" })], async () => [task(705, "in_progress")]);
    const got = await getTaskFlow({ task: 705 }, d);
    const row = got.tasks[0];
    const decisionStage = row.stages!.find((x) => x.stage === "owner_decision") as { state: string; applicable: boolean; blocker: string } | undefined;
    assert.deepEqual([decisionStage?.state, decisionStage?.applicable, decisionStage?.blocker],
        ["unknown", false, `no data: ${NO_FACTS}`]);
    assert.deepEqual(got.sources.decisions, { available: false, observed_at: null, reason: NO_FACTS });
    // The stage changes nothing: the CI wait still decides, and the owner is not asked by it.
    assert.deepEqual([row.state, row.stage, row.waiting_on_owner], ["waiting", "ci", false]);
});

test("round 7, point 2: waiting_since is the run's end where a run states it, null otherwise; next_retry is null without the hub's facts", async () => {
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
    // No state is ready: nothing in this read model can say a task may start now.
    assert.equal((await getTaskFlow({ task: 41 }, d)).tasks[0].state, "unknown");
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

// ---------- round 8 ----------

test("round 8, point B (regression): among waiting stages the earliest decides, and a failed stage before the wait wins; table over CI x review on an open pull request", async () => {
    const reviews: Array<[string, string, string]> = [["", "pending", "waiting"], ["REVIEW_REQUIRED", "pending", "waiting"],
        ["APPROVED", "passed", "approved"], ["CHANGES_REQUESTED", "findings", "failed"]];
    const pr = (ci: string, review: string) => ({ state: "OPEN", ci, failing: ci === "failing" ? ["build"] : [], review, head: "h", checked: 1798166000 });
    const flowOf = async (ci: string, review: string, runState: string) => {
        const d = readsRuns([run({ task_number: 46, run_id: "r46", state: runState, phase: "ended", pr: PR, pr_now: pr(ci, review),
            state_note: "the hub's words" })], async () => [task(46, "in_progress")]);
        const row = (await getTaskFlow({ task: 46 }, d)).tasks[0];
        return [row.stage, row.state];
    };
    // CI still running: CI decides whatever the review says (review required or changes requested come later).
    for (const [review] of reviews) assert.deepEqual(await flowOf("running", review, "waiting_ci"), ["ci", "waiting"], `ci running, review "${review}"`);
    // CI passed: the review decides, approved passes it on to merge, changes requested fails the review.
    assert.deepEqual(await flowOf("passed", "", "waiting_review"), ["review", "waiting"], "ci passed, review empty");
    assert.deepEqual(await flowOf("passed", "REVIEW_REQUIRED", "waiting_review"), ["review", "waiting"], "ci passed, review required");
    assert.deepEqual(await flowOf("passed", "APPROVED", "waiting_review"), ["merge", "waiting"], "ci passed, approved");
    assert.deepEqual(await flowOf("passed", "CHANGES_REQUESTED", "waiting_review"), ["review", "failed"], "ci passed, changes requested");
    // CI failed: the failed CI is before any waiting review, so it decides; with changes requested too, the later failure is the review.
    for (const review of ["", "REVIEW_REQUIRED", "APPROVED"]) assert.deepEqual(await flowOf("failing", review, "waiting_review"), ["ci", "failed"], `ci failing, review "${review}"`);
    assert.deepEqual(await flowOf("failing", "CHANGES_REQUESTED", "waiting_review"), ["review", "failed"], "ci failing, changes requested");
});

test("round 8: no state is ready, and an empty run history never makes a task ready", async () => {
    assert.equal((STATES as readonly string[]).includes("ready"), false);
    const got = await getTaskFlow({ task: 47 }, readsRuns([], async () => [task(47)]));
    assert.equal(got.tasks[0].state, "unknown");
    assert.equal(got.summary.by_state.ready, undefined);
});

// ---------- round 9 ----------

test("round 9, point 1: a job that stopped reporting while checking is not a stalled session: the session ended, the start waits on the agent loop", async () => {
    const d = readsRuns([run({ task_number: 50, run_id: "r50", state: "stale", phase: "checking", last_activity: 1798165090 })], async () => [task(50, "in_progress")]);
    const row = (await getTaskFlow({ task: 50 }, d)).tasks[0];
    assert.equal(row.stages!.find((x) => x.stage === "session")!.state, "complete");
    const start = row.stages!.find((x) => x.stage === "start")!;
    assert.deepEqual([start.state, start.blocker, start.actor, start.owner_action, start.waiting_since],
        ["waiting", "the job stopped reporting while checking", "the agent-tasks loop", false, isoOf(1798165090)]);
    assert.deepEqual([row.state, row.stage, row.waiting_on_owner], ["waiting", "start", false]);
});

test("round 9, point 2: SOLO_AGENT_RUN_RECORDS is always the reader command; a .json path is not read as a copy", async () => {
    let asked = 0;
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(51, "in_progress")],
        exec: async () => { asked += 1; return runList([run({ task_number: 51, run_id: "r51", state: "complete", phase: "ended", pr: PR, pr_now: OPEN })]); },
    };
    const got = await getTaskFlow({ task: 51 }, d);
    assert.deepEqual([asked, got.sources.loop_runs.available], [1, true]);
});

test("round 9, point 3: a done task the list does not hold is complete from the lookup's record, with its title and status", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => { throw new Error("list down"); },
        lookupTasks: async () => [{ number: 52, found: true, blocked_by: [], blocked_reasons: [],
            task: { id: 52, title: "task 52", status: "done", tags: ["agent:claude"], updated_at: null } }],
    };
    const got = await getTaskFlow({ task: 52 }, d);
    assert.deepEqual([got.tasks[0].state, got.tasks[0].task_status, got.tasks[0].title], ["complete", "done", "task 52"]);
});

test("round 9, point 4: CI and review are observed at pr_now.checked, not at the run's last update", async () => {
    const d = readsRuns([CHECKS_RUN({ task_number: 53, run_id: "r53" })], async () => [task(53, "in_progress")]);
    const row = (await getTaskFlow({ task: 53 }, d)).tasks[0];
    assert.equal(row.stages!.find((x) => x.stage === "ci")!.last_observed, isoOf(1798166000));
});

test("round 9, point 5: the owner queue's full count is given beside the list, which is cut at 100", async () => {
    const runs = Array.from({ length: 101 }, (_, i) => run({ task_number: 100 + i, run_id: `o${i}`, state: "stale", phase: "working" }));
    const got = await getTaskFlow({}, readsRuns(runs, async () => []));
    assert.deepEqual([got.summary.waiting_on_owner.length, got.summary.waiting_on_owner_total], [100, 101]);
});

// ---------- round 10 ----------

test("round 10, point 1: a job that stopped reporting never gives a running stage, a fix job included", async () => {
    for (const phase of ["queued", "starting", "working", "checking"]) for (const kind of ["fix", "targeted"]) for (const remote of [{}, { session_id: SESSION }]) {
        const d = readsRuns([run({ kind, task_number: 54, run_id: "r54", state: "stale", phase, remote, last_activity: 1798165090 })], async () => [task(54, "in_progress")]);
        const row = (await getTaskFlow({ task: 54 }, d)).tasks[0];
        const name = `${kind}, ${phase}, ${"session_id" in remote ? "with" : "without"} a session`;
        assert.deepEqual(row.stages!.filter((x) => x.state === "running"), [], name);
        assert.deepEqual([row.state, row.waiting_since], ["waiting", isoOf(1798165090)], name);
        // Only a session that is still open asks for the owner; otherwise the agent loop takes the job up again.
        assert.equal(row.waiting_on_owner, "session_id" in remote && phase !== "checking", name);
    }
    const fix = (await getTaskFlow({ task: 54 }, readsRuns([run({ kind: "fix", task_number: 54, state: "stale", phase: "checking", last_activity: 1798165090 })],
        async () => [task(54, "in_progress")]))).tasks[0];
    assert.deepEqual([fix.stage, fix.blocker, fix.actor], ["fix", "the job stopped reporting while checking", "the merge job"]);
});

test("round 10, point 2: the reader gets longer than the hub's own pull request lookup (30 s plus one 12 s call)", async () => {
    let timeout = 0;
    const d = readsRuns([], async () => [task(55)], { exec: async (_file, _args, ms) => { timeout = Number(ms); return runList([]); } });
    await getTaskFlow({}, d);
    assert.ok(timeout >= 45_000, `timeout ${timeout}`);
});

test("round 10, point 3: an ended run keeps its session and start complete when its pull request could not be read", async () => {
    const d = readsRuns([run({ task_number: 56, run_id: "r56", state: "unknown", phase: "ended", outcome: "pr_opened", pr: PR, pr_now: null,
        state_note: "its pull request was opened; how it stands now was not read" })], async () => [task(56, "in_progress")]);
    const row = (await getTaskFlow({ task: 56 }, d)).tasks[0];
    assert.deepEqual(["start", "session", "pull_request", "ci", "review"].map((n) => stage(row, n).state), ["complete", "complete", "unknown", "unknown", "unknown"]);
    assert.equal(row.state, "unknown");
    // A job that is gone without an outcome proves nothing about its session.
    const gone = await getTaskFlow({ task: 57 }, readsRuns([run({ task_number: 57, state: "unknown", phase: "working" })], async () => [task(57, "in_progress")]));
    assert.equal(stage(gone.tasks[0], "session").state, "unknown");
});

test("round 10, point 4: a task only the lookup found is in the summary's numbers", async () => {
    const got = await getTaskFlow({ task: 58 }, {
        env: {}, now: () => new Date(NOW), listTasks: async () => { throw new Error("list down"); },
        lookupTasks: async () => [{ number: 58, found: true, blocked_by: [], blocked_reasons: ["the owner must choose"],
            task: { id: 58, title: "task 58", status: "blocked", tags: ["agent:claude"], updated_at: null } }],
    });
    assert.equal(got.summary.tasks, 1);
    assert.deepEqual(got.summary.waiting_on_owner, got.tasks[0].waiting_on_owner ? [58] : []);
});

// ---------- round 11 ----------

test("round 11, point 1: a run that failed or went silent on a task marked blocked waits on the owner; without the mark the loop tries again", async () => {
    for (const over of [{ state: "failed", phase: "ended", outcome: "cannot", detail: "the agent said it cannot do it" }, { state: "stale", phase: "checking" }]) {
        const flowOf = async (status: string) => (await getTaskFlow({}, readsRuns([run({ task_number: 60, ...over })], async () => [task(60, status)])));
        const blocked = await flowOf("blocked");
        assert.deepEqual([blocked.tasks[0].waiting_on_owner, blocked.tasks[0].actor, blocked.summary.waiting_on_owner], [true, "the owner", [60]], over.state);
        const open = await flowOf("in_progress");
        assert.deepEqual([open.tasks[0].waiting_on_owner, open.summary.waiting_on_owner], [false, []], over.state);
    }
    // CI that still runs on a blocked task is not the owner's to act on.
    const ci = await getTaskFlow({ task: 60 }, readsRuns([run({ task_number: 60, state: "waiting_ci", phase: "ended", pr: PR, pr_now: { ...OPEN, ci: "running" } })], async () => [task(60, "blocked")]));
    assert.deepEqual([ci.tasks[0].stage, ci.tasks[0].waiting_on_owner], ["ci", false]);
});

test("round 11, point 2: changes requested before a confirmed merge no longer decide the flow", async () => {
    const d = readsRuns([run({ task_number: 61, state: "complete", phase: "ended", outcome: "pr_opened", pr: PR, pr_now: { ...OPEN, state: "MERGED", review: "CHANGES_REQUESTED" } })],
        async () => [task(61, "in_progress")]);
    const row = (await getTaskFlow({ task: 61 }, d)).tasks[0];
    assert.deepEqual([row.state, row.stage, stage(row, "merge").state, stage(row, "review").state], ["waiting", "done", "complete", "unknown"]);
});

test("round 11, point 3: an approved pull request with no checks at all waits to be merged, and its CI is not said to have passed", async () => {
    const d = readsRuns([run({ task_number: 62, state: "waiting_review", phase: "ended", pr: PR, pr_now: { ...OPEN, ci: "none", review: "APPROVED" },
        state_note: "no checks are reported; it waits for review and merge" })], async () => [task(62, "in_progress")]);
    const row = (await getTaskFlow({ task: 62 }, d)).tasks[0];
    assert.deepEqual([row.state, row.stage, row.blocker], ["waiting", "merge", "no checks are reported; it waits for review and merge"]);
    assert.deepEqual([stage(row, "ci").state, stage(row, "ci").blocker], ["unknown", "no checks are reported on the pull request"]);
});

test("round 11, point 4: a pull request closed without merging fails at the pull request; the run and the fix keep what they did", async () => {
    for (const kind of ["targeted", "fix"]) {
        const d = readsRuns([run({ task_number: 63, kind, state: "failed", phase: "ended", outcome: kind === "fix" ? "fix_pushed" : "pr_opened", pr: PR,
            pr_now: { ...OPEN, state: "CLOSED" }, state_note: "its pull request was closed without merging" })], async () => [task(63, "in_progress")]);
        const row = (await getTaskFlow({ task: 63 }, d)).tasks[0];
        assert.deepEqual([row.state, row.stage, row.waiting_on_owner], ["failed", "pull_request", true], kind);
        assert.deepEqual([stage(row, "session").state, stage(row, kind === "fix" ? "fix" : "start").state], ["complete", "complete"], kind);
    }
});

test("round 11, point 5: asking for a task that is not an agent's does not change the summary", async () => {
    const got = await getTaskFlow({ task: 64 }, {
        env: {}, now: () => new Date(NOW), listTasks: async () => { throw new Error("list down"); },
        lookupTasks: async () => [{ number: 64, found: true, blocked_by: [], blocked_reasons: [],
            task: { id: 64, title: "task 64", status: "blocked", tags: [], updated_at: null } }],
    });
    assert.deepEqual([got.tasks.length, got.summary.tasks, got.summary.waiting_on_owner], [1, 0, []]);
});

// ---------- round 12 ----------

test("round 12, point 1: a failed fix job the hub tries again is not the owner's; one of a blocked task is", async () => {
    for (const outcome of ["not_started", "failed"]) {
        const flowOf = async (status: string) => (await getTaskFlow({ task: 65 }, readsRuns([run({ task_number: 65, kind: "fix", state: "failed", phase: "ended", outcome, detail: "the job did not start" })],
            async () => [task(65, status)]))).tasks[0];
        const row = await flowOf("in_progress");
        assert.deepEqual([row.state, row.stage, row.waiting_on_owner], ["failed", "fix", false], outcome);
        assert.match(row.actor, /^the merge job/);
        assert.equal((await flowOf("blocked")).waiting_on_owner, true, outcome);
    }
});

test("round 12, point 2: a review still required on a merged pull request does not decide the flow", async () => {
    const d = readsRuns([run({ task_number: 66, state: "complete", phase: "ended", outcome: "pr_opened", pr: PR, pr_now: { ...OPEN, state: "MERGED", review: "REVIEW_REQUIRED" } })],
        async () => [task(66, "in_progress")]);
    const row = (await getTaskFlow({ task: 66 }, d)).tasks[0];
    assert.deepEqual([row.state, row.stage, stage(row, "review").state], ["waiting", "done", "unknown"]);
});

test("round 12, point 3: a pull request that could not be read is the reason shown, not the missing session of a headless run", async () => {
    const d = readsRuns([run({ task_number: 67, state: "unknown", phase: "ended", outcome: "pr_opened", pr: PR, pr_now: null, remote: { why: "print mode has no session" },
        state_note: "its pull request was opened; how it stands now was not read" })], async () => [task(67, "in_progress")]);
    const row = (await getTaskFlow({ task: 67 }, d)).tasks[0];
    assert.deepEqual([row.state, row.stage, row.blocker], ["unknown", "pull_request", "its pull request was opened; how it stands now was not read"]);
});

test("round 12, point 4: the lookup, read after the list, gives the newer status", async () => {
    const got = await getTaskFlow({ task: 68 }, readsRuns([], async () => [task(68, "in_progress")], {
        lookupTasks: async () => [{ number: 68, found: true, blocked_by: [], blocked_reasons: [],
            task: { id: 68, title: "task 68", status: "done", tags: ["agent:claude"], updated_at: null } }],
    }));
    assert.deepEqual([got.tasks[0].state, got.tasks[0].task_status, got.summary.by_state.complete], ["complete", "done", 1]);
});

// ---------- round 13 ----------

test("round 13, point 2: an old review does not decide a merged pull request whose merge the hub cannot confirm for this run", async () => {
    for (const review of ["CHANGES_REQUESTED", "REVIEW_REQUIRED"]) {
        const d = readsRuns([run({ task_number: 69, state: "unknown", phase: "ended", outcome: "pr_opened", pr: PR, pr_now: { ...OPEN, state: "MERGED", review },
            state_note: "its pull request is merged, but the commit this run pushed is not seen in it" })], async () => [task(69, "in_progress")]);
        const row = (await getTaskFlow({ task: 69 }, d)).tasks[0];
        assert.deepEqual([row.state, row.stage, row.blocker, stage(row, "review").state],
            ["unknown", "pull_request", "its pull request is merged, but the commit this run pushed is not seen in it", "unknown"], review);
    }
});

test("round 13, point 3: every unfinished dependency the Tasks API can return (50) is read as a wait", async () => {
    const blocked_by = Array.from({ length: 50 }, (_, i) => 200 + i);
    const got = await getTaskFlow({ task: 70 }, readsRuns([], async () => [task(70)], { lookupTasks: async () => [{ number: 70, found: true, blocked_by, blocked_reasons: [] }] }));
    assert.deepEqual([got.tasks[0].state, got.tasks[0].stage], ["waiting", "prerequisites"]);
    assert.match(got.tasks[0].actor, / and 40 more$/);
});

test("round 13, point 4: the prerequisites source is available in the whole answer when every task was answered, and says how many were not", async () => {
    const answer = (n: number) => ({ number: n, found: true, blocked_by: [], blocked_reasons: [] });
    const ask = (lookupTasks: FlowDeps["lookupTasks"]) => getTaskFlow({}, readsRuns([], async () => [task(71), task(72)], { lookupTasks }));
    assert.deepEqual((await ask(async (ns) => ns.map(answer))).sources.prerequisites, { available: true, observed_at: NOW, reason: "" });
    const part = (await ask(async () => [answer(71)])).sources.prerequisites;
    assert.deepEqual([part.available, part.reason], [false, "the Tasks API gave no dependency answer for 1 of 2 tasks"]);
});
