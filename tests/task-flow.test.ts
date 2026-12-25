import assert from "node:assert/strict";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
    clean, getTaskFlow, OBSERVATIONS_SCHEMA, SOURCES, STAGES, TASK_FLOW_SCHEMA, type FlowDeps, type FlowTask, type Stage,
} from "../src/task-flow.js";
import { registerTaskFlowTools } from "../src/tools/task-flow.js";

const SNAPSHOT = "/hub/state/task-flow.json";
const NOW = "2026-12-22T10:00:00.000Z";
const SEEN = "2026-12-22T09:55:00.000Z";
const PR = "https://github.com/example/site/pull/9";
const read = Object.fromEntries(SOURCES.filter((s) => s !== "tasks").map((s) => [s, { available: true, observed_at: SEEN }]));
const task = (id: number, status = "todo", tags = ["agent:claude"]): FlowTask => ({ id, title: `task ${id}`, status, tags, updated_at: null });
const met = { prerequisites: { waiting_on: [] } };
const opened = { ...met, loop_run: { run_id: "run-7", outcome: "opened", at: SEEN }, session: { session_id: "s-1", state: "ended" }, pr: { url: PR, state: "open" } };

/** One fixture per case: what the hub's observations hold for the task. */
const FIXTURES: Record<number, Record<string, unknown>> = {
    701: { prerequisites: { waiting_on: [670, 664], since: "2026-12-20T08:00:00Z" } },
    702: { ...met, loop_run: { run_id: "run-2", outcome: "quota_exhausted", reason: "4 tasks today (the limit is 4)", at: SEEN, next_retry: "2026-12-23T00:00:00Z" } },
    703: { ...met, loop_run: { outcome: "host_unavailable", reason: "the Mac did not answer", since: "2026-12-22T07:00:00Z" } },
    704: { ...met, loop_run: { run_id: "run-4", outcome: "started", log: "agent-tasks.log" }, session: { session_id: "s-4", state: "stalled", last_activity: "2026-12-22T06:00:00Z" } },
    705: { ...opened, ci: { state: "pending", since: "2026-12-22T09:30:00Z", url: `${PR}/checks` } },
    706: { ...opened, ci: { state: "passed" }, review: { state: "hold", reason: "label hold", since: "2026-12-21T09:00:00Z" } },
    707: { ...opened, ci: { state: "failed", failing: ["test", "lint"] }, review: { state: "pending" }, fix: { state: "waiting", attempts: 1, max: 2, next_retry: "2026-12-22T11:00:00Z" } },
    708: { ...opened, ci: { state: "passed" }, review: { state: "passed" }, decision: { id: 41, state: "waiting", title: "Deploy the price change", since: "2026-12-21T12:00:00Z" } },
    709: { ...met, loop_run: { run_id: "run-9", outcome: "opened" }, session: { session_id: "s-9", state: "ended" }, pr: { url: PR, state: "merged", merged_at: "2026-12-21T10:00:00Z" }, ci: { state: "passed" }, review: { state: "passed" } },
    710: { ...met, loop_run: { run_id: "run-10", outcome: "skipped", reason: "the repository has 3 agent pull requests open" } },
    711: { ...met },
};
const TASKS = [...Object.keys(FIXTURES).map((n) => task(Number(n), n === "709" ? "done" : "todo")), task(670, "in_progress", []), task(12, "todo", [])];
const doc = (tasks: Array<Record<string, unknown>>, sources: Record<string, unknown> = read) => ({ schema: OBSERVATIONS_SCHEMA, observed_at: SEEN, sources, tasks });
const ALL = doc(Object.entries(FIXTURES).map(([n, o]) => ({ task: Number(n), ...o })));

function deps(observations: unknown = ALL, more: FlowDeps = {}): FlowDeps {
    return {
        env: { SOLO_AGENT_TASK_FLOW: SNAPSHOT }, exists: () => true, readFile: () => JSON.stringify(observations),
        listTasks: async () => TASKS, now: () => new Date(NOW), ...more,
    };
}
async function one(number: number, d: FlowDeps = deps()) {
    const flow = (await getTaskFlow({ task: number }, d)).tasks[0];
    const stage = (name: string) => flow.stages!.find((s) => s.stage === name) as Stage;
    return { flow, stage };
}

test("dependencies: the task waits on its prerequisites, named with their own status", async () => {
    const { flow, stage } = await one(701);
    assert.deepEqual([flow.state, flow.stage, flow.blocker_source], ["waiting", "prerequisites", "prerequisites"]);
    assert.equal(flow.blocker, "waiting on #670 (in_progress), #664 (status unknown)");
    assert.equal(flow.actor, "tasks #670, #664");
    assert.equal(flow.waiting_since, "2026-12-20T08:00:00.000Z");
    assert.equal(stage("start").state, "not_started");
    assert.deepEqual(flow.milestones, { completed: 0, total: 8, unknown: 0 });
});

test("quota: waits with the loop's reason and the next known retry", async () => {
    const { flow } = await one(702);
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.next_retry, flow.run_id],
        ["waiting", "start", "4 tasks today (the limit is 4)", "2026-12-23T00:00:00.000Z", "run-2"]);
    assert.match(flow.actor, /quota/);
});

test("two tries used up: the owner must act, not the run quota", async () => {
    const tried = await getTaskFlow({ task: 702 }, deps(doc([{ task: 702, ...met, loop_run: {
        outcome: "quota_exhausted", reason: "tried twice without a pull request (the limit per task)", at: SEEN,
    } }])));
    const row = tried.tasks[0];
    assert.deepEqual([row.state, row.stage, row.next_retry], ["waiting", "start", null]);
    assert.equal(row.blocker, "tried twice without a pull request (the limit per task)");
    assert.match(row.actor, /^the owner/);
    assert.deepEqual(tried.summary.waiting_on_owner, [702]);
    // A daily limit still resets by itself.
    const daily = await one(702, deps(doc([{ task: 702, ...met, loop_run: { outcome: "quota_exhausted", reason: "4 tasks today (the limit is 4)" } }])));
    assert.match(daily.flow.actor, /resets by itself/);
});

test("host offline: waits for the host, since when", async () => {
    const { flow } = await one(703);
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.waiting_since], ["waiting", "start", "the Mac did not answer", "2026-12-22T07:00:00.000Z"]);
    assert.match(flow.actor, /host/);
});

test("stalled session: waiting since its last activity, with the loop log as evidence", async () => {
    const { flow, stage } = await one(704);
    assert.deepEqual([flow.state, flow.stage, flow.session_id, flow.waiting_since], ["waiting", "session", "s-4", "2026-12-22T06:00:00.000Z"]);
    assert.match(flow.blocker, /stalled: no activity since 2026-12-22T06:00:00.000Z/);
    assert.deepEqual(stage("start").evidence, [{ label: "loop log", ref: "agent-tasks.log" }]);
    assert.equal(stage("pull_request").state, "not_started");
});

test("CI wait: the pull request is open and CI must finish", async () => {
    const { flow, stage } = await one(705);
    assert.deepEqual([flow.state, flow.stage, flow.actor, flow.pr, flow.waiting_since], ["waiting", "ci", "CI", PR, "2026-12-22T09:30:00.000Z"]);
    assert.deepEqual(stage("ci").evidence, [{ label: "checks", ref: `${PR}/checks` }]);
    assert.deepEqual(flow.milestones, { completed: 4, total: 8, unknown: 0 });
});

test("review hold: the owner must act", async () => {
    const { flow } = await one(706);
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.actor, flow.blocker_source], ["waiting", "review", "label hold", "the owner", "reviews"]);
});

test("fix retry: the fix stage applies, counts as a milestone and gives the next retry", async () => {
    const { flow, stage } = await one(707);
    assert.deepEqual([flow.state, flow.stage, flow.next_retry], ["waiting", "fix", "2026-12-22T11:00:00.000Z"]);
    assert.match(flow.blocker, /attempt 1 of 2/);
    assert.deepEqual([stage("ci").state, stage("ci").blocker], ["failed", "failing checks: test, lint"]);
    assert.equal(flow.milestones.total, 9);
    // Once the fix job finished and the checks still fail, the failed CI decides: a pending review does not override it.
    const repaired = await one(707, deps(doc([{ task: 707, ...FIXTURES[707], fix: { state: "done" } }])));
    assert.deepEqual([repaired.flow.state, repaired.flow.stage, repaired.flow.blocker], ["failed", "ci", "failing checks: test, lint"]);
    // A pending review with failed CI and no fix job yet: still the failed CI.
    const noFix = await one(707, deps(doc([{ task: 707, ...FIXTURES[707], fix: undefined }])));
    assert.deepEqual([noFix.flow.state, noFix.flow.stage], ["failed", "ci"]);
});

test("owner decision: waits for the owner on the named decision", async () => {
    const { flow } = await one(708);
    assert.deepEqual([flow.state, flow.stage, flow.actor], ["waiting", "owner_decision", "the owner"]);
    assert.equal(flow.blocker, "waiting for owner decision 41: Deploy the price change");
    assert.equal(flow.milestones.total, 9);
});

test("completion: only the task's own status done completes the flow", async () => {
    const { flow } = await one(709);
    assert.deepEqual([flow.state, flow.stage, flow.blocker, flow.milestones], ["complete", null, "", { completed: 8, total: 8, unknown: 0 }]);
    const merged = await one(709, deps(ALL, { listTasks: async () => [task(709, "todo")] }));
    assert.deepEqual([merged.flow.state, merged.flow.stage], ["waiting", "done"]);
    assert.match(merged.flow.blocker, /merged and the task is not marked done/);
});

test("a loop that exited cleanly without doing the task is skipped work, not a finished task", async () => {
    const { flow } = await one(710);
    assert.deepEqual([flow.state, flow.stage, flow.blocker], ["skipped", "start", "the repository has 3 agent pull requests open"]);
    assert.equal(flow.milestones.completed, 1);
    const ready = await one(711);
    assert.deepEqual([ready.flow.state, ready.flow.stage], ["ready", "start"]);
});

test("unavailable data is shown as unknown with the reason, never as progress", async () => {
    const none = await getTaskFlow({ task: 705 }, { env: {}, listTasks: async () => TASKS, now: () => new Date(NOW) });
    assert.equal(none.sources.sessions.available, false);
    assert.match(none.sources.sessions.reason, /SOLO_AGENT_TASK_FLOW/);
    assert.deepEqual([none.tasks[0].state, none.tasks[0].stage, none.tasks[0].milestones], ["unknown", "prerequisites", { completed: 0, total: 8, unknown: 7 }]);
    assert.match(none.tasks[0].blocker, /^no data: /);
    // Partial: only pull requests and CI were read; the other stages stay unknown beside the measured ones.
    const sources = { pull_requests: read.pull_requests, ci: read.ci, sessions: { available: false, reason: "the session log is not readable" } };
    const partial = await one(705, deps(doc([{ task: 705, ...FIXTURES[705] }], sources)));
    assert.deepEqual([partial.flow.state, partial.flow.stage], ["waiting", "ci"]);
    assert.equal(partial.stage("review").blocker, "no data: the task flow observations do not include this source");
    assert.equal(partial.stage("session").blocker, "no data: the session log is not readable");
    const noTasks = await one(705, deps(ALL, { listTasks: async () => { throw new Error("down"); } }));
    assert.deepEqual([noTasks.stage("done").state, noTasks.flow.task_status, noTasks.flow.state], ["unknown", null, "waiting"]);
    for (const bad of ["not json", JSON.stringify({ schema: "other" })]) {
        const got = await getTaskFlow({}, deps(ALL, { readFile: () => bad }));
        assert.equal(got.sources.ci.available, false);
    }
    const unknownTask = await one(999);
    assert.deepEqual([unknownTask.flow.state, unknownTask.stage("done").blocker], ["unknown", "the Tasks API has no task with this number"]);
    // A task asked for by number that is not an agent task is answered and never counted in the summary.
    assert.equal((await getTaskFlow({ task: 12 }, deps())).summary.tasks, 11);
    // A missing or malformed waiting_on list is unknown, never "prerequisites met".
    for (const prerequisites of [{}, { waiting_on: "none" }, { waiting_on: [670, "x"] }]) {
        const bad = await one(711, deps(doc([{ task: 711, prerequisites }])));
        assert.deepEqual([bad.stage("prerequisites").state, bad.flow.state], ["unknown", "unknown"]);
    }
    // More rows than are read: every observed source is unavailable, no state comes from a cut list.
    const many = await getTaskFlow({}, deps(doc(Array.from({ length: 2001 }, (_, i) => ({ task: i + 1, ...met })))));
    assert.match(many.sources.ci.reason, /more than 2000 tasks/);
    assert.equal(many.summary.by_state.ready, 0);
    assert.equal(clean("Authorization: Bearer abc.def-123 and Bearer zzz999"), "Authorization: Bearer [redacted] and Bearer [redacted]");
});

test("an observed blocker is not hidden by a blocked task, a finished fix, an unread source or a missing prerequisites source", async () => {
    const blocked = (obs: Record<string, unknown>, sources: Record<string, unknown> = read) =>
        one(730, deps(doc([{ task: 730, ...obs }], sources), { listTasks: async () => [task(730, "blocked")] }));
    // A task marked blocked: the closed pull request or the loop's refusal is the cause, with its own source.
    const closed = await blocked({ ...opened, pr: { url: PR, state: "closed" } });
    assert.deepEqual([closed.flow.state, closed.flow.stage, closed.flow.blocker, closed.flow.blocker_source],
        ["failed", "pull_request", "the pull request was closed without merging", "pull_requests"]);
    const refused = await blocked({ ...met, loop_run: { outcome: "blocked", reason: "the repository is archived" } });
    assert.deepEqual([refused.flow.stage, refused.flow.blocker, refused.flow.blocker_source], ["start", "the repository is archived", "loop_runs"]);
    const bare = await blocked({ ...met });
    assert.deepEqual([bare.flow.state, bare.flow.stage, bare.flow.blocker], ["waiting", "done", "the task is marked blocked"]);
    // A finished fix job does not clear a failure: CI and the review say so themselves.
    const fixed = (more: Record<string, unknown>) => one(707, deps(doc([{ task: 707, ...FIXTURES[707], fix: { state: "done" }, ...more }])));
    assert.deepEqual([(await fixed({ review: { state: "passed" } })).flow.state, (await fixed({ review: { state: "passed" } })).flow.stage], ["failed", "ci"]);
    const again = await fixed({ ci: { state: "passed" }, review: { state: "findings", reason: "a new finding after the fix" } });
    assert.deepEqual([again.flow.state, again.flow.stage, again.flow.blocker], ["failed", "review", "a new finding after the fix"]);
    // Partial: only the loop source was read. Skipped work keeps its reason and retry time.
    const loopOnly = { loop_runs: read.loop_runs };
    const skipped = await one(710, deps(doc([{ task: 710, loop_run: { outcome: "no_change", reason: "nothing to change", next_retry: "2026-12-23T02:00:00Z" } }], loopOnly)));
    assert.deepEqual([skipped.flow.state, skipped.flow.stage, skipped.flow.blocker, skipped.flow.next_retry],
        ["skipped", "start", "nothing to change", "2026-12-23T02:00:00.000Z"]);
    assert.equal(skipped.flow.milestones.unknown, 6);
    // The loop waits for prerequisites and the prerequisites source was not read: the wait and its blocker stay.
    const wait = { outcome: "waiting_prerequisites", reason: "waiting on #670", since: "2026-12-21T08:00:00Z", next_retry: "2026-12-22T02:00:00Z" };
    const waits = await one(701, deps(doc([{ task: 701, loop_run: wait }], loopOnly)));
    assert.deepEqual([waits.flow.state, waits.flow.stage, waits.flow.blocker, waits.flow.blocker_source, waits.flow.waiting_since],
        ["waiting", "start", "waiting on #670", "loop_runs", "2026-12-21T08:00:00.000Z"]);
    // With the prerequisites read, that stage names the tasks and decides.
    const named = await one(701, deps(doc([{ task: 701, ...FIXTURES[701], loop_run: wait }])));
    assert.deepEqual([named.flow.stage, named.stage("start").state], ["prerequisites", "not_started"]);
    assert.deepEqual([named.stage("start").waiting_since, named.stage("start").next_retry], ["2026-12-21T08:00:00.000Z", "2026-12-22T02:00:00.000Z"]);
});

test("one task: what the observations lack is asked of the runner as a dry run, for that task only", async () => {
    const asked: number[] = [];
    const runner = (answer: Record<string, unknown>, more: FlowDeps = {}): FlowDeps => ({
        env: {}, listTasks: async () => TASKS, now: () => new Date(NOW),
        askRunner: async (n) => { asked.push(n); return { blocker: "", run: {}, ...answer } as { outcome: string; blocker: string; run: Record<string, unknown> }; },
        ...more,
    });
    const waiting = await getTaskFlow({ task: 701 }, runner({ outcome: "waiting_prerequisites", blocker: "waiting on #670", waiting_on: [670] }));
    assert.deepEqual([waiting.tasks[0].state, waiting.tasks[0].stage, waiting.tasks[0].blocker], ["waiting", "prerequisites", "waiting on #670 (in_progress)"]);
    assert.deepEqual([waiting.sources.prerequisites, waiting.sources.sessions.available],
        [{ available: true, observed_at: NOW, reason: "", only_task: 701 }, false]);
    // The other tasks were not asked about: their stages stay unknown, and the summary counts the asked task as read.
    assert.deepEqual([waiting.summary.by_state.waiting, waiting.summary.by_state.unknown], [1, 9]);
    const state = async (answer: Record<string, unknown>, n = 711) => {
        const row = (await getTaskFlow({ task: n }, runner(answer))).tasks[0];
        return [row.state, row.stage, row.blocker];
    };
    assert.deepEqual(await state({ outcome: "eligible" }), ["ready", "start", ""]);
    assert.deepEqual(await state({ outcome: "quota_exhausted", blocker: "4 tasks today" }), ["waiting", "start", "4 tasks today"]);
    assert.deepEqual(await state({ outcome: "waiting_prerequisites", blocker: "its prerequisites are not done" }), ["waiting", "start", "its prerequisites are not done"]);
    // When the wait began is not known from a dry run; a list too long to name is not cut: the runner's blocker stands.
    const quota = (await getTaskFlow({ task: 711 }, runner({ outcome: "quota_exhausted", blocker: "4 tasks today" }))).tasks[0];
    assert.deepEqual([quota.waiting_since, quota.last_observed], [null, NOW]);
    const long = { outcome: "waiting_prerequisites", blocker: "waiting on 21 tasks", waiting_on: Array.from({ length: 21 }, (_, i) => i + 1) };
    assert.deepEqual(await state(long), ["waiting", "start", "waiting on 21 tasks"]);
    assert.equal((await getTaskFlow({ task: 711 }, runner(long))).sources.prerequisites.available, false);
    const pr = (await getTaskFlow({ task: 711 }, runner({ outcome: "waiting_pr", run: { pr: PR } }))).tasks[0];
    assert.deepEqual([pr.pr, pr.stages!.find((s) => s.stage === "pull_request")!.state, pr.stages!.find((s) => s.stage === "ci")!.state], [PR, "complete", "unknown"]);
    // No answer, an answer that says nothing, or a runner that fails: nothing is concluded.
    for (const d of [runner({ outcome: "unavailable" }), runner({ outcome: "invalid_task" }), runner({}, { askRunner: async () => { throw new Error("down"); } })]) {
        const got = await getTaskFlow({ task: 711 }, d);
        assert.deepEqual([got.tasks[0].state, got.sources.loop_runs.available, got.sources.loop_runs.only_task], ["unknown", false, undefined]);
    }
    // Never asked without a task number, nor when the observations already gave those sources (they win).
    asked.length = 0;
    await getTaskFlow({}, runner({ outcome: "eligible" }));
    const kept = await one(702, deps(ALL, { askRunner: async (n) => { asked.push(n); return { outcome: "eligible", blocker: "", run: {} }; } }));
    assert.deepEqual([asked, kept.flow.blocker], [[], "4 tasks today (the limit is 4)"]);
});

test("a task the loop started is not ready: the runner's record of it fills the missing loop history", async () => {
    const asked: number[] = [];
    const obs = doc([{ task: 711, ...met }], { prerequisites: read.prerequisites, loop_runs: read.loop_runs });
    const live = await getTaskFlow({ task: 711 }, deps(obs, {
        askRunner: async (n) => { asked.push(n); return { outcome: "waiting_pr", blocker: "", run: { pr: PR } }; },
    }));
    const row = live.tasks[0];
    assert.deepEqual(asked, [711]);
    assert.notEqual(row.state, "ready");
    // The runner says the pull request waits for checks, review or merge: the start is waiting, not complete, and the task is waiting.
    assert.deepEqual([row.pr, row.stages!.find((s) => s.stage === "start")!.state, row.stages!.find((s) => s.stage === "pull_request")!.state, row.state], [PR, "waiting", "complete", "waiting"]);
    assert.deepEqual(live.sources.pull_requests, { available: true, observed_at: NOW, reason: "", only_task: 711 });
    assert.equal(live.sources.loop_runs.only_task, undefined);
});

test("the Tasks API's dependencies stand in for missing prerequisites, in batches of 100; observed ones win", async () => {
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
    // The observations give the prerequisites: they win over the Tasks API for that task.
    const observed = await one(12, deps(doc([{ task: 12, prerequisites: { waiting_on: [] } }]), { lookupTasks }));
    assert.deepEqual([observed.flow.stage, observed.stage("prerequisites").state], ["start", "complete"]);
    // A lookup that fails leaves the prerequisites unavailable, as before.
    const failed = await getTaskFlow({ task: 12 }, { env: {}, listTasks: async () => [task(12)], lookupTasks: async () => { throw new Error("down"); }, now: () => new Date(NOW) });
    assert.equal(failed.sources.prerequisites.available, false);
});

test("a reader script is run with --json and nothing else", async () => {
    const calls: string[][] = [];
    const got = await getTaskFlow({ state: "ready" }, {
        env: { SOLO_AGENT_TASK_FLOW: "/hub/agent_task_flow.py", PYTHON: "python3" }, exists: () => true, listTasks: async () => TASKS,
        exec: async (file, args) => {
            calls.push([file, ...args]);
            return JSON.stringify(doc([{ task: 711, ...FIXTURES[711] }]));
        },
    });
    assert.deepEqual(calls, [["python3", "/hub/agent_task_flow.py", "--json"]]);
    assert.deepEqual(got.tasks.map((t) => t.task), [711]);
});

test("summary covers all agent tasks; filters and paging bound the rows", async () => {
    const all = await getTaskFlow({}, deps());
    assert.equal(all.schema, TASK_FLOW_SCHEMA);
    assert.equal(all.summary.tasks, 11); // tasks 670 and 12 carry no agent tag and no observation
    assert.deepEqual(all.summary.by_state, { not_started: 0, ready: 1, running: 0, waiting: 8, failed: 0, skipped: 1, complete: 1, unknown: 0 });
    assert.deepEqual(all.summary.waiting_on_owner, [708, 706, 704]); // 710 is skipped work for the loop to retry, not the owner
    assert.ok(all.tasks.every((t) => t.stages === undefined));
    const by = async (query: Record<string, unknown>) => (await getTaskFlow(query, deps())).tasks.map((t) => t.task);
    assert.deepEqual(await by({ state: "waiting", stage: "start" }), [703, 702]);
    assert.deepEqual(await by({ waiting_on_owner: true, state: "waiting" }), [708, 706, 704]);
    assert.deepEqual(await by({ run_id: "run-4" }), [704]);
    assert.deepEqual(await by({ session_id: "s-9" }), [709]);
    assert.deepEqual(await by({ pr: PR, state: "complete" }), [709]);
    const page = await getTaskFlow({ limit: 2, offset: 1 }, deps());
    assert.deepEqual([page.tasks.map((t) => t.task), page.matched, page.truncated], [[710, 709], 11, true]);
    await assert.rejects(getTaskFlow({ limit: 500 }, deps()));
    await assert.rejects(getTaskFlow({ tasks: 1 }, deps()));
});

test("upstream text is bounded and cleaned; only https links without credentials are evidence", async () => {
    assert.equal(clean("failed\u0000 with token=abc123 and ghp_abcdefghijklmnopqrstuvwx"), "failed with token=[redacted] and [redacted]");
    const { flow, stage } = await one(720, deps(doc([{
        task: 720, ...met,
        loop_run: { run_id: "bad id!", outcome: "failed", reason: `password: hunter2 ${"x".repeat(900)}`, log: "file:///Users/me/.env", at: "not a date" },
        pr: { url: "https://user:pw@github.com/a/b/pull/1?token=1", state: "open" }, ci: { state: "pending", url: "http://ci.example/1" },
    }])));
    assert.ok(stage("start").blocker.startsWith("password: [redacted]") && stage("start").blocker.length <= 300);
    assert.deepEqual([stage("start").evidence, stage("ci").evidence, flow.pr, flow.run_id], [[], [], null, null]);
    assert.deepEqual(flow.stages!.map((s) => s.stage), [...STAGES]);
});

test("get_task_flow is a read-only tool that returns the same model", async () => {
    const server = new McpServer({ name: "test", version: "0" });
    registerTaskFlowTools({ server }, deps());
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
