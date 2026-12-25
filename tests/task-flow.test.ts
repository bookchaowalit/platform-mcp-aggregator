import assert from "node:assert/strict";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
    clean, getTaskFlow, RUN_RECORDS_SCHEMA, STAGES, TASK_FLOW_SCHEMA, type FlowDeps, type FlowTask, type Stage, type StageName, type State,
} from "../src/task-flow.js";
import { registerTaskFlowTools } from "../src/tools/task-flow.js";

const RECORDS = "/hub/run_records.py";
const NOW = "2026-12-22T10:00:00.000Z";
const PR = "https://github.com/example/site/pull/9";
const PR10 = "https://github.com/example/site/pull/10";
const SESSION = "11111111-2222-3333-4444-555555555555";
const task = (id: number, status = "todo", tags = ["agent:claude"]): FlowTask => ({ id, title: `task ${id}`, status, tags, updated_at: null });
const TASKS = [...[701, 702, 703, 704, 705, 706, 707, 708, 710, 711].map((n) => task(n)), task(709, "done"), task(670, "in_progress", []), task(12, "todo", [])];
/** The Tasks API's dependencies: 701 waits on 670 and 664; every other number has none. */
const BLOCKED_BY: Record<number, number[]> = { 701: [670, 664] };
const lookup = (blocked: Record<number, number[]> = BLOCKED_BY) => async (numbers: number[]) => numbers.map((n) => ({
    number: n, found: true, blocked_by: blocked[n] ?? [], blocked_reasons: [] as string[],
}));

/** One run record as the hub's `run_records.py list --json` writes it (only the fields the reader uses). */
function run(over: Record<string, unknown>) {
    return {
        run_id: "run-x", schema: RUN_RECORDS_SCHEMA, kind: "targeted", task_number: 701, branch: "agents/task-t701", state: "working", outcome: null,
        phase: "working", created: 1798165000, updated: 1798165100, last_activity: 1798165090,
        remote: { available: true, session_id: SESSION, url: "https://claude.ai/code/session_x" }, pr: null, pr_now: null, detail: "", state_note: "", ...over,
    };
}
const runList = (runs: Array<Record<string, unknown>>) => JSON.stringify({ schema: RUN_RECORDS_SCHEMA, host: "wsl", runs });
/** The run records are read (an empty list when no run is given) and the Tasks API answers for every task. */
function deps(runs: Array<Record<string, unknown>> = [], more: FlowDeps = {}): FlowDeps {
    return {
        env: { SOLO_AGENT_RUN_RECORDS: RECORDS }, exists: () => true, exec: async () => runList(runs),
        listTasks: async () => TASKS, lookupTasks: lookup(), now: () => new Date(NOW), ...more,
    };
}
async function one(number: number, d: FlowDeps = deps()) {
    const flow = (await getTaskFlow({ task: number }, d)).tasks[0];
    const stage = (name: string) => flow.stages!.find((s) => s.stage === name) as Stage;
    return { flow, stage };
}
/** Only the hub's targeted runner answers (a dry run of one task); no run records and no Tasks API dependencies. */
function runner(answer: Record<string, unknown>, more: FlowDeps = {}): FlowDeps {
    return {
        env: {}, listTasks: async () => TASKS, now: () => new Date(NOW),
        askRunner: async () => ({ blocker: "", run: {}, ...answer }) as { outcome: string; blocker: string; run: Record<string, unknown> },
        ...more,
    };
}

// The ciWait run of task 705: the pull request is open and its checks run.
const CI_WAIT_705 = run({ task_number: 705, run_id: "r705", state: "waiting_ci", phase: "ended", pr: PR,
    pr_now: { state: "OPEN", ci: "running", failing: [], review: "", head: "h", checked: 1798166000 }, state_note: "checks are running on its pull request" });

test("dependencies: the task waits on its prerequisites, named with their own status", async () => {
    const { flow, stage } = await one(701);
    assert.deepEqual([flow.state, flow.stage, flow.blocker_source], ["waiting", "prerequisites", "prerequisites"]);
    assert.equal(flow.blocker, "waiting on #670 (in_progress), #664 (status unknown)");
    assert.equal(flow.actor, "tasks #670, #664");
    // No run of the task in the run records: unknown with the window as its reason, never not_started.
    assert.equal(stage("start").state, "unknown");
    assert.match(stage("start").blocker, /last 7 days/);
    assert.deepEqual(flow.milestones, { completed: 0, total: 8, unknown: 6 });
});

test("quota: the runner's wait for the run quota is waiting, with its reason and that it resets by itself", async () => {
    const { flow } = await one(702, deps([], {
        askRunner: async () => ({ outcome: "quota_exhausted", blocker: "4 tasks today (the limit is 4)", run: {} }),
    }));
    assert.deepEqual([flow.state, flow.stage, flow.blocker], ["waiting", "start", "4 tasks today (the limit is 4)"]);
    assert.match(flow.actor, /resets by itself/);
    assert.equal(flow.waiting_on_owner, false);
});

test("two tries used up: the owner must act, not the run quota", async () => {
    const tried = await getTaskFlow({ task: 702 }, runner({ outcome: "quota_exhausted", blocker: "tried twice without a pull request (the limit per task)" }));
    const row = tried.tasks[0];
    assert.deepEqual([row.state, row.stage], ["waiting", "start"]);
    assert.equal(row.blocker, "tried twice without a pull request (the limit per task)");
    assert.match(row.actor, /^the owner/);
    assert.deepEqual(tried.summary.waiting_on_owner, [702]);
});

test("host offline: waits for the host", async () => {
    const got = await getTaskFlow({ task: 703 }, runner({ outcome: "host_unavailable", blocker: "the Mac did not answer" }));
    const row = got.tasks[0];
    assert.deepEqual([row.state, row.stage, row.blocker], ["waiting", "start", "the Mac did not answer"]);
    assert.match(row.actor, /host/);
});

test("stalled session: the owner must act; the session is the one the run record names", async () => {
    const { flow, stage } = await one(704, deps([run({ task_number: 704, run_id: "r704", state: "stale", phase: "working",
        state_note: "its job is alive, but no activity was seen for 25 min" })]));
    assert.deepEqual([flow.state, flow.stage, flow.session_id, flow.waiting_on_owner], ["waiting", "session", SESSION, true]);
    assert.equal(flow.blocker, "its job is alive, but no activity was seen for 25 min");
    assert.equal(stage("start").state, "running");
    // The stalled session's wait began at its last activity, which the run record states.
    assert.equal(flow.waiting_since, new Date(1798165090 * 1000).toISOString());
    // The run does not say whether a pull request exists: that stays unknown, not not_started.
    assert.equal(stage("pull_request").state, "unknown");
});

test("CI wait: the pull request is open and CI must finish", async () => {
    const { flow, stage } = await one(705, deps([CI_WAIT_705]));
    assert.deepEqual([flow.state, flow.stage, flow.actor, flow.pr], ["waiting", "ci", "CI", PR]);
    assert.equal(flow.blocker, "checks are running on its pull request");
    assert.deepEqual(stage("ci").evidence, [{ label: "checks", ref: PR }]);
    // The start and the session are complete; the review has no answer from GitHub, so it is unknown.
    assert.deepEqual(flow.milestones, { completed: 4, total: 8, unknown: 1 });
});

test("review wait: the reviewer must act (the review is required)", async () => {
    const { flow } = await one(706, deps([run({ task_number: 706, run_id: "r706", state: "waiting_review", phase: "ended", pr: PR10,
        pr_now: { state: "OPEN", ci: "passed", failing: [], review: "REVIEW_REQUIRED", head: "h", checked: 1798166000 } })]));
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.actor, flow.blocker_source],
        ["waiting", "review", "the pull request waits for review", "the reviewer", "reviews"]);
    assert.equal(flow.waiting_on_owner, false);
});

test("fix job: a running fix job is the fix stage; a failed one is the owner's", async () => {
    const fixRun = (state: string, note: string) => run({ kind: "fix", task_number: null, branch: "agents/task-t707", run_id: "r707-fix", state, phase: "working", state_note: note });
    const running = await one(707, deps([fixRun("working", "")]));
    assert.deepEqual([running.flow.state, running.flow.stage, running.flow.blocker], ["running", "fix", "a fix job is running"]);
    const failed = await one(707, deps([fixRun("failed", "the fix job could not fix it")]));
    assert.deepEqual([failed.flow.state, failed.flow.stage, failed.flow.blocker, failed.flow.waiting_on_owner],
        ["failed", "fix", "the fix job could not fix it", true]);
});

test("completion: only the task's own status done completes the flow", async () => {
    const merged = run({ task_number: 709, run_id: "r709", state: "complete", phase: "ended", pr: PR, commit: "h",
        remote: { available: true, session_id: "sess-709-abcd" }, pr_now: { state: "MERGED", ci: "passed", failing: [], review: "APPROVED", head: "h", checked: 1798166000 } });
    const { flow } = await one(709, deps([merged]));
    // The merged pull request has no CI answer of its own (a merged run's CI is not read): that one stage stays unknown.
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.session_id, flow.milestones],
        ["complete", null, "", "sess-709-abcd", { completed: 7, total: 8, unknown: 1 }]);
    const notDone = await one(709, deps([merged], { listTasks: async () => [task(709, "todo")] }));
    assert.deepEqual([notDone.flow.state, notDone.flow.stage], ["waiting", "done"]);
    assert.match(notDone.flow.blocker, /merged and the task is not marked done/);
});

test("no record is not ready: an empty run history leaves the start unknown; only the runner's eligible answer makes it ready", async () => {
    const { flow } = await one(711);
    assert.deepEqual([flow.state, flow.stage], ["unknown", "start"]);
    assert.match(flow.blocker, /last 7 days/);
    const eligible = await getTaskFlow({ task: 711 }, deps([], { askRunner: async () => ({ outcome: "eligible", blocker: "", run: {} }) }));
    assert.deepEqual([eligible.tasks[0].state, eligible.tasks[0].stage], ["ready", "start"]);
});

test("unavailable data is shown as unknown with the reason, never as progress", async () => {
    const none = await getTaskFlow({ task: 705 }, { env: {}, listTasks: async () => TASKS, now: () => new Date(NOW) });
    assert.equal(none.sources.sessions.available, false);
    assert.match(none.sources.sessions.reason, /SOLO_AGENT_RUN_RECORDS/);
    assert.deepEqual([none.tasks[0].state, none.tasks[0].stage, none.tasks[0].milestones], ["unknown", "prerequisites", { completed: 0, total: 8, unknown: 7 }]);
    assert.match(none.tasks[0].blocker, /^no data: /);
    // Partial: a run that does not say its pull request leaves the stages it does not state unknown beside the measured ones.
    const partial = await one(705, deps([run({ task_number: 705, run_id: "r705", state: "working", phase: "working" })]));
    assert.deepEqual([partial.flow.state, partial.flow.stage], ["running", "session"]);
    assert.equal(partial.stage("ci").blocker, "no data: the newest run of this task does not say this");
    const noTasks = await one(705, deps([CI_WAIT_705], { listTasks: async () => { throw new Error("down"); } }));
    assert.deepEqual([noTasks.stage("done").state, noTasks.flow.task_status, noTasks.flow.state], ["unknown", null, "waiting"]);
    for (const bad of ["not json", JSON.stringify({ schema: "other" })]) {
        const got = await getTaskFlow({}, deps([], { exec: async () => bad }));
        assert.equal(got.sources.ci.available, false);
        assert.equal(got.sources.loop_runs.available, false);
    }
    const unknownTask = await one(999);
    assert.deepEqual([unknownTask.flow.state, unknownTask.stage("done").blocker], ["unknown", "the Tasks API has no task with this number"]);
    // A task asked for by number that is not an agent task is answered and never counted in the summary.
    assert.equal((await getTaskFlow({ task: 12 }, deps())).summary.tasks, 11);
    // A run that names no task number and no branch is not read for any task.
    assert.deepEqual((await getTaskFlow({}, deps([run({ task_number: null, branch: "main" })]))).summary.tasks, 11);
    assert.equal(clean("Authorization: Bearer abc.def-123 and Bearer zzz999"), "Authorization: Bearer [redacted] and Bearer [redacted]");
});

test("a task marked blocked: an observed cause is named with its own source, not the blocked mark", async () => {
    const blocked = (runs: Array<Record<string, unknown>>) => deps(runs, { listTasks: async () => [task(730, "blocked")] });
    const closed = await one(730, blocked([run({ task_number: 730, run_id: "r730", state: "failed", phase: "ended", pr: PR,
        pr_now: { state: "CLOSED", ci: "none", failing: [], review: "", head: "h", checked: 1798166000 } })]));
    assert.deepEqual([closed.flow.state, closed.flow.stage, closed.flow.blocker, closed.flow.blocker_source],
        ["failed", "pull_request", "the pull request was closed without merging", "pull_requests"]);
    const refused = await getTaskFlow({ task: 730 }, runner({ outcome: "blocked", blocker: "the repository is archived" }, { listTasks: async () => [task(730, "blocked")] }));
    assert.deepEqual([refused.tasks[0].state, refused.tasks[0].stage, refused.tasks[0].blocker, refused.tasks[0].blocker_source],
        ["waiting", "start", "the repository is archived", "loop_runs"]);
    // No cause observed: the blocked mark is the answer, at done.
    const bare = await one(730, blocked([]));
    assert.deepEqual([bare.flow.state, bare.flow.stage, bare.flow.blocker], ["waiting", "done", "the task is marked blocked"]);
});

test("one task: what the run records and the Tasks API lack is asked of the runner as a dry run, for that task only", async () => {
    const asked: number[] = [];
    const answering = (answer: Record<string, unknown>, more: FlowDeps = {}): FlowDeps => runner(answer, {
        askRunner: async (n) => { asked.push(n); return { blocker: "", run: {}, ...answer } as { outcome: string; blocker: string; run: Record<string, unknown> }; },
        ...more,
    });
    const waiting = await getTaskFlow({ task: 701 }, answering({ outcome: "waiting_prerequisites", blocker: "waiting on #670", waiting_on: [670] }));
    assert.deepEqual([waiting.tasks[0].state, waiting.tasks[0].stage, waiting.tasks[0].blocker], ["waiting", "prerequisites", "waiting on #670 (in_progress)"]);
    assert.deepEqual([waiting.sources.prerequisites, waiting.sources.sessions.available],
        [{ available: true, observed_at: NOW, reason: "", only_task: 701 }, false]);
    // The other tasks were not asked about: their stages stay unknown, and the summary counts the asked task as read.
    assert.deepEqual([waiting.summary.by_state.waiting, waiting.summary.by_state.unknown, waiting.summary.by_state.complete], [1, 9, 1]);
    const state = async (answer: Record<string, unknown>, n = 711) => {
        const row = (await getTaskFlow({ task: n }, answering(answer))).tasks[0];
        return [row.state, row.stage, row.blocker];
    };
    assert.deepEqual(await state({ outcome: "eligible" }), ["ready", "start", ""]);
    assert.deepEqual(await state({ outcome: "quota_exhausted", blocker: "4 tasks today" }), ["waiting", "start", "4 tasks today"]);
    assert.deepEqual(await state({ outcome: "waiting_prerequisites", blocker: "its prerequisites are not done" }), ["waiting", "start", "its prerequisites are not done"]);
    // When the wait began is not known from a dry run, its last observation is the answer's time; a list too long to name is not cut.
    const quota = (await getTaskFlow({ task: 711 }, answering({ outcome: "quota_exhausted", blocker: "4 tasks today" }))).tasks[0];
    assert.equal(quota.last_observed, NOW);
    const long = { outcome: "waiting_prerequisites", blocker: "waiting on 21 tasks", waiting_on: Array.from({ length: 21 }, (_, i) => i + 1) };
    assert.deepEqual(await state(long), ["waiting", "start", "waiting on 21 tasks"]);
    assert.equal((await getTaskFlow({ task: 711 }, answering(long))).sources.prerequisites.available, false);
    const pr = (await getTaskFlow({ task: 711 }, answering({ outcome: "waiting_pr", run: { pr: PR } }))).tasks[0];
    assert.deepEqual([pr.pr, pr.stages!.find((s) => s.stage === "pull_request")!.state], [PR, "complete"]);
    // No answer, an answer that says nothing, or a runner that fails: nothing is concluded.
    for (const d of [answering({ outcome: "unavailable" }), answering({ outcome: "invalid_task" }), answering({}, { askRunner: async () => { throw new Error("down"); } })]) {
        const got = await getTaskFlow({ task: 711 }, d);
        assert.deepEqual([got.tasks[0].state, got.sources.loop_runs.available, got.sources.loop_runs.only_task], ["unknown", false, undefined]);
    }
    // Never asked without a task number, nor when the run records already gave those sources for the task.
    asked.length = 0;
    await getTaskFlow({}, answering({ outcome: "eligible" }));
    // The run says its start, session and pull request: the runner is not asked for anything.
    const kept = await one(702, deps([run({ task_number: 702, run_id: "r702", state: "working", phase: "working", pr: PR,
        pr_now: { state: "OPEN", ci: "passed", failing: [], review: "", head: "h", checked: 1798166000 } })], {
        askRunner: async (n) => { asked.push(n); return { outcome: "eligible", blocker: "", run: {} }; },
    }));
    assert.deepEqual([asked, kept.flow.state], [[], "running"]);
});

test("a task the loop started is not ready: the runner's record of it is the start", async () => {
    const asked: number[] = [];
    const live = await getTaskFlow({ task: 711 }, runner({}, {
        env: { SOLO_AGENT_RUN_RECORDS: RECORDS }, exists: () => true, exec: async () => runList([]),
        askRunner: async (n) => { asked.push(n); return { outcome: "waiting_pr", blocker: "", run: { pr: PR } }; },
    }));
    const row = live.tasks[0];
    assert.deepEqual(asked, [711]);
    assert.notEqual(row.state, "ready");
    // The runner says the pull request waits for checks, review or merge: the start is waiting, not complete, and the task is waiting.
    assert.deepEqual([row.pr, row.stages!.find((s) => s.stage === "start")!.state, row.stages!.find((s) => s.stage === "pull_request")!.state, row.state],
        [PR, "waiting", "complete", "waiting"]);
    assert.equal(live.sources.loop_runs.only_task, undefined);
});

test("the Tasks API's dependencies stand in for missing prerequisites, in batches of 100", async () => {
    const calls: number[][] = [];
    const lookupTasks = async (numbers: number[]) => {
        calls.push(numbers);
        return numbers.map((n) => ({
            number: n, found: true,
            blocked_by: n === 12 ? [670] : [],
            blocked_reasons: n === 13 ? ["waiting for an answer from the owner"] : [],
        }));
    };
    const many = Array.from({ length: 150 }, (_, i) => task(i + 1));
    const got = await getTaskFlow({ task: 12 }, { env: {}, listTasks: async () => many, lookupTasks, now: () => new Date(NOW) });
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.length <= 100));
    assert.deepEqual(calls.flat().sort((a, b) => a - b), many.map((t) => t.id));
    assert.deepEqual(got.sources.prerequisites, { available: true, observed_at: NOW, reason: "" });
    assert.deepEqual([got.tasks[0].state, got.tasks[0].stage, got.tasks[0].blocker], ["waiting", "prerequisites", "waiting on #670 (status unknown)"]);
    // A task marked blocked: its blocker reasons are shown, not only "marked blocked".
    const blocked = await getTaskFlow({ task: 13 }, { env: {}, listTasks: async () => [task(13, "blocked")], lookupTasks, now: () => new Date(NOW) });
    assert.deepEqual([blocked.tasks[0].stage, blocked.tasks[0].blocker], ["done", "the task is marked blocked: waiting for an answer from the owner"]);
    // A lookup that fails leaves the prerequisites unavailable.
    const failed = await getTaskFlow({ task: 12 }, { env: {}, listTasks: async () => [task(12)], lookupTasks: async () => { throw new Error("down"); }, now: () => new Date(NOW) });
    assert.equal(failed.sources.prerequisites.available, false);
});

test("a reader script is run with --json and nothing else; the answer is the run records' model", async () => {
    const calls: string[][] = [];
    const got = await getTaskFlow({ state: "running" }, {
        env: { SOLO_AGENT_RUN_RECORDS: "/hub/run_records.py", PYTHON: "python3" }, exists: () => true, listTasks: async () => TASKS,
        lookupTasks: lookup(),
        exec: async (file, args) => {
            calls.push([file, ...args]);
            return runList([run({ task_number: 711, run_id: "r711", state: "working", phase: "working" })]);
        },
    });
    assert.deepEqual(calls, [["python3", "/hub/run_records.py", "list", "--json", "--days", "7"]]);
    assert.deepEqual(got.tasks.map((t) => t.task), [711]);
});

test("summary covers all agent tasks; filters and paging bound the rows", async () => {
    const runs = [
        run({ task_number: 704, run_id: "r704", state: "stale", phase: "working", state_note: "its job is alive, but no activity was seen for 25 min" }),
        CI_WAIT_705,
        run({ task_number: 706, run_id: "r706", state: "waiting_review", phase: "ended", pr: PR10,
            pr_now: { state: "OPEN", ci: "passed", failing: [], review: "REVIEW_REQUIRED", head: "h", checked: 1798166000 } }),
        run({ kind: "fix", task_number: null, branch: "agents/task-t707", run_id: "r707", state: "working", phase: "working" }),
        run({ task_number: 708, run_id: "r708", state: "working", phase: "checking", state_note: "the agent's turn is over; the job checks and pushes" }),
        run({ task_number: 709, run_id: "r709", state: "complete", phase: "ended", pr: PR, commit: "h", remote: { available: true, session_id: "sess-709-abcd" },
            pr_now: { state: "MERGED", ci: "passed", failing: [], review: "APPROVED", head: "h", checked: 1798166000 } }),
        run({ task_number: 710, run_id: "r710", state: "failed", phase: "ended", detail: "the agent changed nothing" }),
    ];
    const all = await getTaskFlow({}, deps(runs));
    assert.equal(all.schema, TASK_FLOW_SCHEMA);
    assert.equal(all.summary.tasks, 11);
    assert.deepEqual(all.summary.by_state, { not_started: 0, ready: 0, running: 2, waiting: 4, failed: 1, skipped: 0, complete: 1, unknown: 3 });
    assert.deepEqual(all.summary.waiting_on_owner, [704]);
    assert.ok(all.tasks.every((t) => t.stages === undefined));
    const by = async (query: Record<string, unknown>) => (await getTaskFlow(query, deps(runs))).tasks.map((t) => t.task);
    assert.deepEqual(await by({ state: "waiting", stage: "ci" }), [705]);
    assert.deepEqual(await by({ waiting_on_owner: true, state: "waiting" }), [704]);
    assert.deepEqual(await by({ run_id: "r704" }), [704]);
    assert.deepEqual(await by({ session_id: "sess-709-abcd" }), [709]);
    assert.deepEqual(await by({ pr: PR, state: "complete" }), [709]);
    const page = await getTaskFlow({ limit: 2, offset: 1 }, deps(runs));
    assert.deepEqual([page.tasks.map((t) => t.task), page.matched, page.truncated], [[710, 709], 11, true]);
    await assert.rejects(getTaskFlow({ limit: 500 }, deps()));
    await assert.rejects(getTaskFlow({ tasks: 1 }, deps()));
});

test("upstream text is bounded and cleaned; only https links without credentials are evidence", async () => {
    assert.equal(clean("failed\u0000 with token=abc123 and ghp_abcdefghijklmnopqrstuvwx"), "failed with token=[redacted] and [redacted]");
    const { flow, stage } = await one(720, deps([run({ task_number: 720, run_id: "bad id!", state: "failed", phase: "ended",
        state_note: `password: hunter2 ${"x".repeat(900)}`, pr: "https://user:pw@github.com/a/b/pull/1?token=1" })], {
        lookupTasks: lookup({}),
    }));
    assert.ok(stage("start").blocker.startsWith("password: [redacted]") && stage("start").blocker.length <= 300);
    assert.deepEqual([stage("start").evidence, stage("pull_request").evidence, flow.pr, flow.run_id], [[], [], null, null]);
    assert.deepEqual(flow.stages!.map((s) => s.stage), [...STAGES]);
});

// Every state run_records.py state_of can return (queued, starting, working, stale, waiting_ci, waiting_review, complete,
// failed, unknown), and a working job that is checking and pushing. Each row: the stage states of the run, then the task.
const STATE_ROWS: Array<{ name: string; over: Record<string, unknown>; stages: [State, State, State, State, State]; flow: [State, StageName] }> = [
    { name: "queued", over: { state: "queued", phase: "queued" }, stages: ["running", "unknown", "unknown", "unknown", "unknown"], flow: ["running", "start"] },
    { name: "starting", over: { state: "starting", phase: "starting" }, stages: ["running", "running", "unknown", "unknown", "unknown"], flow: ["running", "session"] },
    { name: "working", over: { state: "working", phase: "working" }, stages: ["running", "running", "unknown", "unknown", "unknown"], flow: ["running", "session"] },
    { name: "working, checking", over: { state: "working", phase: "checking", state_note: "the agent's turn is over; the job checks and pushes" },
        stages: ["running", "complete", "unknown", "unknown", "unknown"], flow: ["running", "start"] },
    { name: "stale", over: { state: "stale", phase: "working", state_note: "its job is alive, but no activity was seen for 25 min" },
        stages: ["running", "waiting", "unknown", "unknown", "unknown"], flow: ["waiting", "session"] },
    { name: "waiting_ci", over: { state: "waiting_ci", phase: "ended", pr: PR, pr_now: { state: "OPEN", ci: "running", failing: [], review: "", head: "h", checked: 1798166000 }, state_note: "checks are running on its pull request" },
        stages: ["complete", "complete", "complete", "waiting", "unknown"], flow: ["waiting", "ci"] },
    { name: "waiting_review", over: { state: "waiting_review", phase: "ended", pr: PR, pr_now: { state: "OPEN", ci: "passed", failing: [], review: "REVIEW_REQUIRED", head: "h", checked: 1798166000 }, state_note: "its checks passed; it waits for review and merge" },
        stages: ["complete", "complete", "complete", "complete", "waiting"], flow: ["waiting", "review"] },
    { name: "complete", over: { state: "complete", phase: "ended", pr: PR, commit: "h", pr_now: { state: "MERGED", ci: "passed", failing: [], review: "APPROVED", head: "h", checked: 1798166000 } },
        stages: ["complete", "complete", "complete", "unknown", "complete"], flow: ["waiting", "done"] },
    { name: "failed", over: { state: "failed", phase: "ended", detail: "the agent changed nothing" }, stages: ["failed", "failed", "unknown", "unknown", "unknown"], flow: ["failed", "session"] },
    { name: "unknown", over: { state: "unknown", phase: "", state_note: "its record has no phase" }, stages: ["unknown", "unknown", "unknown", "unknown", "unknown"], flow: ["unknown", "start"] },
];

test("every state run_records.py state_of can return has its mapping, one row each", async () => {
    let number = 800;
    for (const row of STATE_ROWS) {
        number += 1;
        const got = (await getTaskFlow({ task: number }, deps([run({ task_number: number, run_id: `s${number}`, ...row.over })], {
            listTasks: async () => [task(number, "in_progress")],
        }))).tasks[0];
        const stateOf = (name: string) => got.stages!.find((s) => s.stage === name)!.state;
        const stages = [stateOf("start"), stateOf("session"), stateOf("pull_request"), stateOf("ci"), stateOf("review")];
        assert.deepEqual(stages, row.stages, `${row.name}: start, session, pull request, CI, review`);
        assert.deepEqual([got.state, got.stage], row.flow, `${row.name}: task state and deciding stage`);
    }
});

test("get_task_flow is a read-only tool that returns the same model", async () => {
    const server = new McpServer({ name: "test", version: "0" });
    registerTaskFlowTools({ server }, deps([run({ task_number: 706, run_id: "r706", state: "waiting_review", phase: "ended", pr: PR10,
        pr_now: { state: "OPEN", ci: "passed", failing: [], review: "REVIEW_REQUIRED", head: "h", checked: 1798166000 } })], {
        askRunner: async () => { throw new Error("no runner in this test"); },
    }));
    const client = new Client({ name: "test", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_task_flow")!;
    assert.deepEqual([tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint], [true, false]);
    const result = await client.callTool({ name: "get_task_flow", arguments: { task: 706 } });
    const data = result.structuredContent as { tasks: Array<{ task: number; stage: string; stages: unknown[] }> };
    assert.deepEqual([data.tasks[0].task, data.tasks[0].stage, data.tasks[0].stages.length], [706, "review", 10]);
    const refused = await client.callTool({ name: "get_task_flow", arguments: { state: "done" } });
    assert.equal(refused.isError, true);
    await Promise.all([client.close(), server.close()]);
});
