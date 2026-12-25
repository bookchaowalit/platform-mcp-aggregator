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

test("rule 1: a newer run does not inherit an older attempt's pull request, CI or fix; the same run id joins", async () => {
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
    const six = (await getTaskFlow({ task: 6 }, d)).tasks[0];
    assert.equal(six.pr, PR);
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
