import assert from "node:assert/strict";
import { test } from "node:test";
import { getTaskFlow, OBSERVATIONS_SCHEMA, type FlowDeps, type FlowTask } from "../src/task-flow.js";

// Regression tests for the five review findings on get_task_flow (task #677, review of 8fc4d07).
const NOW = "2026-12-25T10:00:00.000Z";
const PR = "https://github.com/example/site/pull/9";
const RUN_SCHEMA = "solo-empire.agent-run.v1";
const SESSION = "11111111-2222-3333-4444-555555555555";
const task = (id: number, status = "todo", tags = ["agent:claude"]): FlowTask => ({ id, title: `task ${id}`, status, tags, updated_at: null });
const all = { available: true, observed_at: "2026-12-25T09:55:00.000Z", reason: "" };
const everything = Object.fromEntries(["loop_runs", "sessions", "pull_requests", "ci", "reviews", "fixes", "decisions", "prerequisites"].map((s) => [s, all]));
const snapshot = (tasks: Array<Record<string, unknown>>, sources: Record<string, unknown> = everything) => JSON.stringify({
    schema: OBSERVATIONS_SCHEMA, observed_at: "2026-12-25T09:55:00.000Z", tasks, sources,
});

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

test("finding 1: run records are read with their own schema; the newest run of a task decides", async () => {
    const calls: string[][] = [];
    const runs = [
        run({ run_id: "r-old", state: "failed", outcome: "cannot", phase: "ended", detail: "the agent changed nothing", created: 1798160000 }),
        run({ run_id: "r-new", state: "working", created: 1798165000 }),
        run({ run_id: "r-fix", kind: "fix", task_number: null, branch: "agents/task-t8", state: "waiting_review", pr: PR,
            pr_now: { state: "OPEN", ci: "passed", failing: [], review: "REVIEW_REQUIRED", head: "abc", checked: 1798166000 }, created: 1798166000 }),
        run({ run_id: "r-roadmap", task_number: null, task: "dp-t4", branch: "agents/task-dp-t4", state: "failed", created: 1798167000 }),
    ];
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py", PYTHON: "python3" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(5, "in_progress")],
        exec: async (file, args) => { calls.push([file, ...args]); return runList(runs); },
    };
    const five = await getTaskFlow({ task: 5 }, d);
    assert.deepEqual(calls, [["python3", "/hub/run_records.py", "list", "--json", "--days", "7"]]);
    assert.equal(five.sources.loop_runs.available, true);
    // The run that was started last is the one that decides; the failed run before it is superseded.
    assert.deepEqual([five.tasks[0].state, five.tasks[0].stage, five.tasks[0].run_id, five.tasks[0].session_id], ["running", "session", "r-new", SESSION]);
    // A fix run names its task by its branch; its pull request, CI and the review it waits for are read.
    const eight = (await getTaskFlow({ task: 8 }, d)).tasks[0];
    assert.deepEqual([eight.state, eight.stage, eight.run_id, eight.pr], ["waiting", "review", "r-fix", PR]);
    assert.equal(eight.stages!.find((s) => s.stage === "ci")!.state, "complete");
    // A roadmap run names no owner task: it is not in the list.
    const listed = await getTaskFlow({}, d);
    assert.deepEqual(listed.tasks.map((t) => t.task), [8, 5]);
    assert.deepEqual((await getTaskFlow({ run_id: "r-fix" }, d)).tasks.map((t) => t.task), [8]);
});

test("finding 1: a run record that says unknown stays unknown, and another schema is not read", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(6, "in_progress")],
        exec: async () => runList([run({ task_number: 6, state: "unknown", state_note: "its job is gone without an outcome" })]),
    };
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.equal(six.stages!.find((s) => s.stage === "start")!.state, "unknown");
    const other: FlowDeps = { ...d, exec: async () => JSON.stringify({ schema: OBSERVATIONS_SCHEMA, tasks: [] }) };
    const got = await getTaskFlow({}, other);
    assert.equal(got.sources.loop_runs.available, false);
    assert.match(got.sources.loop_runs.reason, /solo-empire\.agent-run\.v1/);
});

test("finding 1: the snapshot's session of an unread source is replaced by the run records' session", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json", SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true,
        now: () => new Date(NOW), listTasks: async () => [task(5, "in_progress")],
        readFile: () => snapshot([{ task: 5, session: { session_id: "s-old", state: "failed" } }], { loop_runs: all, sessions: { available: false, reason: "the session reader is down" } }),
        exec: async () => runList([run({ state: "working" })]),
    };
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.deepEqual([five.stages!.find((s) => s.stage === "session")!.state, five.session_id], ["running", SESSION]);
});

test("finding 2: an already running loop run is a running start, not a completed one", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(11, "in_progress")],
        askRunner: async () => ({ outcome: "already_running", blocker: "", run: {} }),
    };
    const got = (await getTaskFlow({ task: 11 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage], ["running", "start"]);
    assert.equal(got.stages!.find((s) => s.stage === "start")!.state, "running");
});

test("finding 3 (rule 3): a blocked task keeps the pull request link; the state is unknown until a source says closed", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(12, "in_progress")],
        askRunner: async () => ({ outcome: "blocked", blocker: "its pull request was closed without merging", run: { pr: PR } }),
    };
    const got = (await getTaskFlow({ task: 12 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage, got.pr], ["waiting", "start", PR]);
    assert.equal(got.stages!.find((s) => s.stage === "pull_request")!.state, "unknown");
});

test("finding 4: only a stage whose own record says the owner must act is in the owner queue", async () => {
    const tasks = [21, 22, 23, 24].map((n) => task(n));
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => tasks,
        readFile: () => snapshot([
            // Skipped, the loop retries it itself: the owner is only named in the text.
            { task: 21, loop_run: { run_id: "r-21", outcome: "skipped", reason: "the repository has 3 agent pull requests open" } },
            // CI failed, a fix job is waiting to try: the fix job acts next.
            { task: 22, loop_run: { run_id: "r-22", outcome: "opened" }, session: { state: "ended" }, pr: { url: PR, state: "open" },
                ci: { state: "failed", failing: ["test"] }, fix: { state: "waiting", attempts: 1, max: 2, since: "2026-12-25T09:00:00Z" } },
            // A review hold is the owner's call.
            { task: 23, loop_run: { run_id: "r-23", outcome: "opened" }, session: { state: "ended" }, pr: { url: PR, state: "open" },
                ci: { state: "passed" }, review: { state: "hold", reason: "label hold" } },
            // A failed loop run: the next run tries again.
            { task: 24, loop_run: { run_id: "r-24", outcome: "failed", reason: "the agent crashed" } },
        ], everything),
    };
    const got = await getTaskFlow({}, d);
    assert.deepEqual(got.summary.waiting_on_owner, [23]);
    assert.deepEqual(got.tasks.map((t) => [t.task, t.waiting_on_owner]).sort((a, b) => a[0] - b[0]), [[21, false], [22, false], [23, true], [24, false]]);
});

test("finding 5: prerequisites of a task the Tasks API does not know are unknown, not a stale snapshot record", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(7), task(8)],
        // The snapshot's prerequisites source was not read: its records are not to be trusted.
        readFile: () => snapshot([{ task: 7, prerequisites: { waiting_on: [4] } }, { task: 8, prerequisites: { waiting_on: [4] } }],
            { ...everything, prerequisites: { available: false, observed_at: null, reason: "the prerequisites reader is down" } }),
        lookupTasks: async (numbers) => numbers.map((n) => (n === 7
            ? { number: 7, found: false, blocked_by: [], blocked_reasons: [] }
            : { number: n, found: true, blocked_by: [], blocked_reasons: [] })),
    };
    const seven = await getTaskFlow({ task: 7 }, d);
    assert.notEqual(seven.tasks[0].stages!.find((s) => s.stage === "prerequisites")!.state, "waiting");
    assert.equal(seven.tasks[0].stages!.find((s) => s.stage === "prerequisites")!.state, "unknown");
    assert.equal(seven.sources.prerequisites.available, false);
    // The Tasks API knows task 8 and says it waits for nothing: that answer is used, the stale record is not.
    const eight = await getTaskFlow({ task: 8 }, d);
    assert.equal(eight.tasks[0].stages!.find((s) => s.stage === "prerequisites")!.state, "complete");
});

const OLD = "2026-12-24T12:00:00.000Z";
const SNAP_OLD = { observed_at: OLD };

test("rule 1: a newer run does not inherit an older attempt's pull request, CI or fix (one source per task)", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json", SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true,
        now: () => new Date(NOW), listTasks: async () => [task(5, "in_progress"), task(6, "in_progress")],
        readFile: () => snapshot([
            { task: 5, loop_run: { run_id: "r-old", outcome: "opened", ...SNAP_OLD }, pr: { url: PR, state: "open", ...SNAP_OLD },
                ci: { state: "failed", failing: ["test"], ...SNAP_OLD }, fix: { run_id: "r-old", state: "waiting", ...SNAP_OLD } },
            { task: 6, loop_run: { run_id: "r-same", outcome: "opened", ...SNAP_OLD }, pr: { url: PR, state: "open", ...SNAP_OLD } },
        ]),
        exec: async () => runList([run({ run_id: "r-new", task_number: 5, state: "working" }), run({ run_id: "r-same", task_number: 6, state: "working" })]),
    };
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.deepEqual([five.state, five.stage, five.pr, five.run_id], ["running", "session", null, "r-new"]);
    // The run is newer than the snapshot entry of its task: the run stands alone, so the entry's pull request is not carried over.
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.equal(six.pr, null);
});

test("rule 2: a task without a run record keeps the snapshot's status; a run record never makes a stage not_started", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(5, "in_progress"), task(6, "todo")],
        exec: async () => runList([run({ task_number: 5, state: "working" })]),
    };
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    const runStages = ["start", "session", "pull_request", "ci", "review", "fix"];
    for (const name of runStages) {
        assert.notEqual(six.stages!.find((s) => s.stage === name)!.state, "not_started", name);
        assert.notEqual(six.stages!.find((s) => s.stage === name)!.state, "ready", name);
    }
    assert.equal(six.stages!.find((s) => s.stage === "start")!.state, "unknown");
    // A task with a run record that has no pull request or CI: those stages are unknown too, never not_started.
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.equal(five.stages!.find((s) => s.stage === "ci")!.state, "unknown");
    assert.equal(five.stages!.find((s) => s.stage === "pull_request")!.state, "unknown");
});

test("rule 4: a session stage exists only with a native link or id; queued and headless runs say why", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(5, "in_progress"), task(6, "in_progress"), task(7, "in_progress")],
        exec: async () => runList([
            run({ task_number: 5, state: "queued", phase: "queued", remote: { available: false, why: "the session has given no claude.ai link yet" } }),
            run({ task_number: 6, state: "working", phase: "working", remote: { available: false, why: "headless run: no session" } }),
            run({ task_number: 7, state: "working", phase: "working" }),
        ]),
    };
    const five = (await getTaskFlow({ task: 5 }, d)).tasks[0];
    assert.deepEqual([five.stages!.find((s) => s.stage === "session")!.state, five.stages!.find((s) => s.stage === "session")!.blocker], ["unknown", "the session has given no claude.ai link yet"]);
    assert.equal(five.session_id, null);
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.deepEqual([six.stages!.find((s) => s.stage === "session")!.state, six.stages!.find((s) => s.stage === "session")!.blocker], ["unknown", "headless run: no session"]);
    // A native working session is running by its phase.
    const seven = (await getTaskFlow({ task: 7 }, d)).tasks[0];
    assert.equal(seven.stages!.find((s) => s.stage === "session")!.state, "running");
});

test("rule 5: the review is GitHub's review decision: changes requested fails, approved completes, review required waits", async () => {
    const pr = (review: string) => ({ state: "OPEN", ci: "passed", failing: [], review, head: "abc", checked: 1798166000 });
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [9, 10, 11, 12].map((n) => task(n, "in_progress")),
        exec: async () => runList([
            run({ task_number: 9, state: "waiting_review", pr: PR, pr_now: pr("CHANGES_REQUESTED") }),
            run({ task_number: 10, state: "waiting_review", pr: PR, pr_now: pr("REVIEW_REQUIRED") }),
            run({ task_number: 11, state: "complete", phase: "ended", pr: PR, pr_now: { ...pr("APPROVED"), state: "MERGED" } }),
            run({ task_number: 12, state: "waiting_review", pr: PR, pr_now: pr("") }),
        ]),
    };
    const review = async (n: number) => {
        const row = (await getTaskFlow({ task: n }, d)).tasks[0];
        return [row.stages!.find((s) => s.stage === "review")!.state, row.pr];
    };
    assert.deepEqual(await review(9), ["failed", PR]);
    assert.deepEqual(await review(10), ["waiting", PR]);
    assert.deepEqual(await review(11), ["complete", PR]);
    assert.deepEqual(await review(12), ["unknown", PR]);
});

test("rule 3 (explicit): a pull request the run record says is CLOSED is a failed pull request", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(13, "in_progress")],
        exec: async () => runList([run({ task_number: 13, state: "failed", phase: "ended", pr: PR,
            pr_now: { state: "CLOSED", ci: "none", failing: [], review: "", head: "abc", checked: 1798166000 } })]),
    };
    const row = (await getTaskFlow({ task: 13 }, d)).tasks[0];
    assert.equal(row.stages!.find((s) => s.stage === "pull_request")!.state, "failed");
    assert.equal(row.pr, PR);
});

test("first unknown: a stage with no data (prerequisites) does not hide a known later one that is running", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(14, "in_progress"), task(15, "in_progress")],
        exec: async () => runList([
            run({ task_number: 14, state: "unknown", state_note: "its job is gone without an outcome" }),
            run({ task_number: 15, state: "working", phase: "working" }),
        ]),
    };
    // Prerequisites have no source here: "no data". The start is unknown with a reason, which is the stage that says more.
    const fourteen = (await getTaskFlow({ task: 14 }, d)).tasks[0];
    assert.equal(fourteen.stage, "start");
    const fifteen = (await getTaskFlow({ task: 15 }, d)).tasks[0];
    assert.deepEqual([fifteen.state, fifteen.stage], ["running", "session"]);
});

test("point 1: a working headless run is a running start; its session stays unknown with the record's why", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(20, "in_progress"), task(21, "in_progress")],
        exec: async () => runList([
            run({ task_number: 20, state: "working", phase: "working", remote: { available: false, why: "headless run: no session" } }),
            run({ task_number: 21, state: "failed", phase: "ended", detail: "the agent changed nothing", remote: { available: false, why: "headless run: no session" } }),
        ]),
    };
    const twenty = (await getTaskFlow({ task: 20 }, d)).tasks[0];
    assert.deepEqual([twenty.state, twenty.stage], ["running", "start"]);
    const session = twenty.stages!.find((s) => s.stage === "session")!;
    assert.deepEqual([session.state, session.blocker], ["unknown", "headless run: no session"]);
    // A run whose phase has ended is not running.
    const twentyOne = (await getTaskFlow({ task: 21 }, d)).tasks[0];
    assert.notEqual(twentyOne.stages!.find((s) => s.stage === "start")!.state, "running");
});

test("point 2: a merged pull request is a completed merge only when the hub says the run is complete", async () => {
    const merged = { state: "MERGED", ci: "passed", failing: [], review: "", head: "abc", checked: 1798166000 };
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(22, "in_progress"), task(28, "in_progress")],
        exec: async () => runList([
            run({ task_number: 22, state: "unknown", state_note: "the pushed commit is not in the merged pull request", pr: PR, pr_now: merged }),
            run({ task_number: 28, state: "complete", phase: "ended", pr: PR, pr_now: merged, commit: "abc" }),
        ]),
    };
    const twentyTwo = (await getTaskFlow({ task: 22 }, d)).tasks[0];
    const merge = twentyTwo.stages!.find((s) => s.stage === "merge")!;
    assert.deepEqual([merge.state, merge.blocker, twentyTwo.pr], ["unknown", "the pushed commit is not in the merged pull request", PR]);
    // Guard: a run the hub calls complete has a completed merge.
    const twentyEight = (await getTaskFlow({ task: 28 }, d)).tasks[0];
    assert.equal(twentyEight.stages!.find((s) => s.stage === "merge")!.state, "complete");
});

test("point 3: after a join on the same run, a known value beats an unknown one and the newer of two known values wins", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json", SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true,
        now: () => new Date(NOW), listTasks: async () => [task(23, "in_progress"), task(24, "in_progress")],
        readFile: () => snapshot([
            { task: 23, loop_run: { run_id: "r23", outcome: "opened", observed_at: "2026-12-25T09:00:00.000Z" },
                pr: { url: PR, state: "open", observed_at: "2026-12-25T09:00:00.000Z" } },
            { task: 24, loop_run: { run_id: "r24", outcome: "opened", observed_at: "2026-12-24T00:00:00.000Z" },
                pr: { url: PR, state: "open", observed_at: "2026-12-24T00:00:00.000Z" } },
        ]),
        exec: async () => runList([
            run({ run_id: "r23", task_number: 23, state: "unknown", state_note: "its job is gone", pr: PR }),
            run({ run_id: "r24", task_number: 24, state: "complete", phase: "ended", pr: PR,
                pr_now: { state: "MERGED", ci: "passed", failing: [], review: "", head: "abc", checked: 1798166000 }, commit: "abc" }),
        ]),
    };
    const twentyThree = (await getTaskFlow({ task: 23 }, d)).tasks[0];
    assert.deepEqual([twentyThree.stages!.find((s) => s.stage === "start")!.state, twentyThree.stages!.find((s) => s.stage === "pull_request")!.state, twentyThree.pr],
        ["complete", "complete", PR]);
    // The run record is newer than the snapshot's open pull request, so its merged state wins.
    const twentyFour = (await getTaskFlow({ task: 24 }, d)).tasks[0];
    assert.equal(twentyFour.stages!.find((s) => s.stage === "merge")!.state, "complete");
});

test("point 4: a runner's waiting_pr is a waiting start with its blocker and the pull request link", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(25, "in_progress")],
        askRunner: async () => ({ outcome: "waiting_pr", blocker: "the pull request waits for checks", run: { pr: PR } }),
    };
    const got = (await getTaskFlow({ task: 25 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage, got.blocker, got.pr], ["waiting", "start", "the pull request waits for checks", PR]);
});

test("point 5: an open owner stage (a failed last fix, a pending decision) decides over a failed CI", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(26, "in_progress"), task(27, "in_progress")],
        readFile: () => snapshot([
            { task: 26, loop_run: { run_id: "r26", outcome: "opened" }, session: { state: "ended" }, pr: { url: PR, state: "open" },
                ci: { state: "failed", failing: ["test"] }, fix: { state: "failed", reason: "the fix job could not fix it", attempts: 2, max: 2 } },
            { task: 27, loop_run: { run_id: "r27", outcome: "opened" }, session: { state: "ended" }, pr: { url: PR, state: "open" },
                ci: { state: "failed", failing: ["lint"] }, decision: { id: 41, state: "waiting", title: "Deploy the price change" } },
        ]),
    };
    const twentySix = (await getTaskFlow({ task: 26 }, d)).tasks[0];
    assert.deepEqual([twentySix.state, twentySix.stage, twentySix.waiting_on_owner], ["failed", "fix", true]);
    const twentySeven = (await getTaskFlow({ task: 27 }, d)).tasks[0];
    assert.deepEqual([twentySeven.stage, twentySeven.waiting_on_owner], ["owner_decision", true]);
    // Without an owner stage, a failed CI still decides and is not the owner's.
    const plain: FlowDeps = { ...d, readFile: () => snapshot([{ task: 26, loop_run: { run_id: "r26", outcome: "opened" }, session: { state: "ended" }, pr: { url: PR, state: "open" }, ci: { state: "failed", failing: ["test"] } }]) };
    const ci = (await getTaskFlow({ task: 26 }, plain)).tasks[0];
    assert.deepEqual([ci.stage, ci.waiting_on_owner], ["ci", false]);
});

test("point A: the run stages of a task come from one source: a newer snapshot entry does not mix with an older run's CI", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json", SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true,
        now: () => new Date(NOW), listTasks: async () => [task(30, "in_progress")],
        readFile: () => snapshot([{ task: 30, observed_at: "2026-12-25T09:00:00.000Z", loop_run: { run_id: "r30a", outcome: "opened" }, pr: { url: PR, state: "open" } }]),
        // An older run of the same pull request, with failed CI: it must not come back into the newer snapshot entry.
        exec: async () => runList([run({ run_id: "r30b", task_number: 30, state: "waiting_ci", pr: PR,
            pr_now: { state: "OPEN", ci: "failing", failing: ["test"], review: "", head: "x", checked: 1798166000 } })]),
    };
    const got = (await getTaskFlow({ task: 30 }, d)).tasks[0];
    assert.notEqual(got.state, "failed");
    assert.equal(got.stages!.find((s) => s.stage === "ci")!.state, "not_started");
    assert.equal(got.pr, PR);
});

test("point A (guard): a merged pull request is not overruled by a failed CI of the same source", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(31, "in_progress")],
        readFile: () => snapshot([{ task: 31, loop_run: { run_id: "r31", outcome: "opened" }, session: { state: "ended" },
            pr: { url: PR, state: "merged" }, ci: { state: "failed", failing: ["test"] } }]),
    };
    const got = (await getTaskFlow({ task: 31 }, d)).tasks[0];
    assert.notEqual(got.state, "failed");
    assert.equal(got.stages!.find((s) => s.stage === "merge")!.state, "complete");
});

test("point B: a waiting_ci run without pr_now keeps its CI wait, with the hub's words and the pull request link", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(32, "in_progress")],
        exec: async () => runList([run({ task_number: 32, state: "waiting_ci", pr: PR, state_note: "checks are running on its pull request" })]),
    };
    const got = (await getTaskFlow({ task: 32 }, d)).tasks[0];
    const ci = got.stages!.find((s) => s.stage === "ci")!;
    assert.deepEqual([got.state, got.stage, ci.state, ci.blocker], ["waiting", "ci", "waiting", "checks are running on its pull request"]);
    assert.ok(ci.evidence.some((e) => e.ref === PR));
});

test("point B: a waiting_review run without pr_now keeps its review wait, with the hub's words", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(33, "in_progress")],
        exec: async () => runList([run({ task_number: 33, state: "waiting_review", pr: PR, state_note: "its checks passed; it waits for review and merge" })]),
    };
    const got = (await getTaskFlow({ task: 33 }, d)).tasks[0];
    const review = got.stages!.find((s) => s.stage === "review")!;
    assert.deepEqual([review.state, review.blocker], ["waiting", "its checks passed; it waits for review and merge"]);
});

test("point C: the run_id filter matches any run id the task's chosen run carries (its loop run and its fix run)", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/state/task-flow.json" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(37, "in_progress")],
        readFile: () => snapshot([{ task: 37, loop_run: { run_id: "rA", outcome: "opened" }, fix: { run_id: "rB", state: "done" } }]),
    };
    assert.deepEqual((await getTaskFlow({ run_id: "rB" }, d)).tasks.map((t) => t.task), [37]);
    assert.deepEqual((await getTaskFlow({ run_id: "rA" }, d)).tasks.map((t) => t.task), [37]);
});

test("point D: a native session is any of remote.session, remote.session_id or remote.url; the identifier is session_id, else session", async () => {
    const d: FlowDeps = {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py" }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => [task(41, "in_progress"), task(42, "in_progress")],
        exec: async () => runList([
            run({ task_number: 41, state: "working", phase: "working", remote: { available: true, session: "abc123" } }),
            run({ task_number: 42, state: "working", phase: "working", remote: { available: true, session_id: SESSION } }),
        ]),
    };
    const fortyOne = (await getTaskFlow({ task: 41 }, d)).tasks[0];
    assert.deepEqual([fortyOne.stages!.find((s) => s.stage === "session")!.state, fortyOne.session_id], ["running", "abc123"]);
    const fortyTwo = (await getTaskFlow({ task: 42 }, d)).tasks[0];
    assert.deepEqual([fortyTwo.stages!.find((s) => s.stage === "session")!.state, fortyTwo.session_id], ["running", SESSION]);
});
