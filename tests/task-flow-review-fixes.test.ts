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
            pr_now: { state: "OPEN", ci: "passed", failing: [], review: "", head: "abc", checked: 1798166000 }, created: 1798166000 }),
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

test("finding 3: a blocked task with a closed pull request is a failed pull request with its link", async () => {
    const d: FlowDeps = {
        env: {}, now: () => new Date(NOW), listTasks: async () => [task(12, "in_progress")],
        askRunner: async () => ({ outcome: "blocked", blocker: "its pull request was closed without merging", run: { pr: PR } }),
    };
    const got = (await getTaskFlow({ task: 12 }, d)).tasks[0];
    assert.deepEqual([got.state, got.stage, got.pr], ["failed", "pull_request", PR]);
    assert.equal(got.stages!.find((s) => s.stage === "pull_request")!.state, "failed");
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
