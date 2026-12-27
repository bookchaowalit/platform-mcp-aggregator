import assert from "node:assert/strict";
import { test } from "node:test";
import { getTaskFlow, parseFacts, type FlowDeps, type FlowTask, type LookedUpTask } from "../src/task-flow.js";

// Task #932: owner decisions and retry times from the hub's facts, and the small gaps left by #677.
const NOW = "2026-12-27T10:00:00.000Z";
const PR = "https://github.com/example/site/pull/9";
const RECORDS = "/hub/run_records.py", FACTS = "/hub/task_flow_facts.py";
const T0 = 1798165000;
const iso = (sec: number) => new Date(sec * 1000).toISOString();
const task = (id: number, status = "todo"): FlowTask => ({ id, title: `task ${id}`, status, tags: ["agent:claude"], updated_at: null });

const run = (over: Record<string, unknown> = {}) => ({
    run_id: "r5", kind: "targeted", task_number: 5, branch: "agents/task-t5", state: "failed", outcome: "failed", phase: "ended", created: T0,
    ended: T0 + 60, updated: T0 + 60, last_activity: T0 + 50, remote: { session_id: "11111111-2222-3333-4444-555555555555" }, pr: null, pr_now: null,
    detail: "its verification failed", state_note: "its verification failed", agent_done: null, pr_stands: null, ...over,
});
const facts = (over: Record<string, unknown> = {}) => ({
    schema: "solo-empire.task-flow-facts.v1", generated: T0,
    decisions: { read: true, at: T0 + 100, note: "", page: "https://owner.example/decisions", open: [] },
    retries: { read: true, at: T0 + 100, note: "", tasks: { 5: { at: T0 + 6660, tries: 1 } } }, ...over,
});
function deps(tasks: FlowTask[], runs: Array<Record<string, unknown>>, said: unknown = facts(), more: FlowDeps = {}): FlowDeps {
    return {
        env: { SOLO_AGENT_RUN_RECORDS: RECORDS, SOLO_TASK_FLOW_FACTS: FACTS }, exists: () => true, now: () => new Date(NOW),
        listTasks: async () => tasks,
        exec: async (_file, args) => {
            if (args[0] !== FACTS) return JSON.stringify({ schema: "solo-empire.agent-run.v1", runs });
            if (said === null) throw new Error("no answer");
            return JSON.stringify(said);
        }, ...more,
    };
}
const one = async (n: number, d: FlowDeps) => {
    const got = await getTaskFlow({ task: n }, d);
    return { row: got.tasks[0], sources: got.sources, stage: (name: string) => got.tasks[0].stages!.find((s) => s.stage === name)! };
};

test("an open question on the decision desk waits for the owner and decides a blocked task", async () => {
    const open = [{ task: 5, question: "Publish it?", state: "open", since: T0 + 10 }];
    const d = deps([task(5, "blocked"), task(6)], [run()], facts({ decisions: { read: true, at: T0 + 100, page: "https://owner.example/decisions", open } }));
    const { row, stage, sources } = await one(5, d);
    assert.deepEqual([row.stage, row.state, row.actor, row.waiting_on_owner, row.waiting_since, row.blocker],
        ["owner_decision", "waiting", "the owner", true, iso(T0 + 10), "waits for the owner's decision: Publish it?"]);
    assert.deepEqual(stage("owner_decision").evidence, [{ label: "decision page", ref: "https://owner.example/decisions" }]);
    assert.equal(row.waiting_on_owner_decision, true);
    assert.deepEqual(sources.decisions, { available: true, observed_at: iso(T0 + 100), reason: "" });
    assert.deepEqual((await getTaskFlow({}, d)).summary.waiting_on_owner, [5]);
    assert.deepEqual((await getTaskFlow({}, d)).summary.waiting_on_owner_decision, [5]);
    // A task without a question: read, and nothing to decide.
    const other = (await one(6, d)).stage("owner_decision");
    assert.deepEqual([other.state, other.applicable, other.blocker], ["not_started", false, ""]);
});

test("an answered question waits for the desk, and one about a finished task is ignored", async () => {
    const asked = (state: string) => facts({ decisions: { read: true, at: T0, open: [{ task: 5, question: "?", state, since: T0 }] } });
    const { stage } = await one(5, deps([task(5, "blocked")], [], asked("answered")));
    assert.deepEqual([stage("owner_decision").actor, stage("owner_decision").owner_action], ["the decision desk", false]);
    const done = await one(5, deps([task(5, "done")], [], asked("open")));
    assert.deepEqual([done.row.state, done.row.waiting_on_owner, done.stage("owner_decision").applicable], ["complete", false, false]);
});

test("an answered question outranks the old failure of a blocked task, but not what still needs the owner or runs", async () => {
    const answered = facts({ decisions: { read: true, at: T0, note: "", open: [{ task: 5, question: "?", state: "answered", since: T0 + 100 }] } });
    const row = async (status: string, runs: Array<Record<string, unknown>>) => (await one(5, deps([task(5, status)], runs, answered))).row;
    const waitsForDesk = ["owner_decision", "waiting", "the decision desk", false];
    for (const over of [{}, { agent_done: true }, { kind: "fix", outcome: "cannot" }, { kind: "fix" }]) {
        const got = await row("blocked", [run(over)]);
        assert.deepEqual([got.stage, got.state, got.actor, got.waiting_on_owner], waitsForDesk, JSON.stringify(over));
    }
    // What failed after the question was asked, or nobody knows when, is not answered by it.
    for (const ended of [T0 + 200, null]) assert.equal((await row("blocked", [run({ ended })])).stage, "session", String(ended));
    const checks = (since: number | null) => run({ state: "waiting_ci", outcome: "pr_opened", pr: PR, pr_stands: { stage: "checks_failed", since, checked: T0 + 900 },
        pr_now: { state: "OPEN", ci: "failing", review: "", failing: ["build"], checked: T0 + 900 } });
    assert.equal((await row("blocked", [checks(T0 + 90)])).stage, "owner_decision");
    for (const since of [T0 + 200, null]) assert.equal((await row("blocked", [checks(since)])).stage, "ci", String(since));
    // A session that is still open and went silent needs the owner, whatever was answered.
    const silent = await row("blocked", [run({ state: "stale", phase: "working", outcome: null, ended: null })]);
    assert.deepEqual([silent.stage, silent.waiting_on_owner], ["session", true]);
    const working = await row("blocked", [run({ kind: "fix", state: "working", phase: "working", outcome: null, ended: null })]);
    assert.deepEqual([working.stage, working.state], ["fix", "running"]);
    // Not blocked any more: the task's own failure decides as before.
    assert.equal((await row("todo", [run()])).stage, "session");
});

test("of several questions about one task the open one counts, in either order", async () => {
    const q = (state: string) => ({ task: 5, question: state, state, since: T0 });
    for (const open of [[q("open"), q("answered")], [q("answered"), q("open")]]) {
        const { row } = await one(5, deps([task(5, "blocked")], [run()], facts({ decisions: { read: true, at: T0, note: "", open } })));
        assert.deepEqual([row.stage, row.waiting_on_owner, row.blocker], ["owner_decision", true, "waits for the owner's decision: open"]);
    }
});

test("of several questions of the same state the newest counts, in either order", () => {
    const q = (state: string, since: number | null) => ({ task: 5, question: `${state} ${since}`, state, since });
    const pick = (open: unknown[]) => parseFacts(facts({ decisions: { read: true, at: T0, note: "", open } }))!.facts.decisions.get(5)?.question;
    for (const state of ["open", "answered"]) for (const old of [T0, null]) {
        assert.equal(pick([q(state, T0 + 50), q(state, old)]), `${state} ${T0 + 50}`);
        assert.equal(pick([q(state, old), q(state, T0 + 50)]), `${state} ${T0 + 50}`);
    }
    // An older open one still beats a newer answered one.
    assert.equal(pick([q("open", T0), q("answered", T0 + 50)]), `open ${T0}`);
});

test("next_retry: only of a task that is todo and whose run failed", async () => {
    const next = async (status: string, over = {}, said: unknown = facts()) => (await one(5, deps([task(5, status)], [run(over)], said))).row.next_retry;
    assert.equal(await next("todo"), iso(T0 + 6660));
    assert.equal(await next("blocked"), null);
    assert.equal(await next("todo", { state: "working", phase: "working", outcome: null, ended: null }), null);
    assert.equal(await next("todo", {}, facts({ retries: { read: true, at: T0, note: "", tasks: {} } })), null);
    const paused = await one(5, deps([task(5)], [run()], facts({ retries: { read: true, at: T0, note: "the loop is paused", tasks: {} } })));
    assert.deepEqual([paused.row.next_retry, paused.sources.retries.available, paused.sources.retries.reason], [null, true, "the loop is paused"]);
});

test("facts that cannot be read leave both sources unknown with the reason, and the rest is answered", async () => {
    for (const said of [null, { schema: "other" }, []]) {
        const { row, sources, stage } = await one(5, deps([task(5)], [run()], said));
        assert.deepEqual([row.state, row.next_retry, sources.decisions.available, sources.retries.available], ["failed", null, false, false]);
        assert.equal(stage("owner_decision").state, "unknown");
    }
    const quiet = parseFacts(facts({ decisions: { read: false, at: T0, note: "the decision desk has not run lately", open: [{ task: 5, state: "open" }] } }))!;
    assert.deepEqual([quiet.decisions.available, quiet.decisions.reason, quiet.facts.decisions.size], [false, "the decision desk has not run lately", 0]);
    // Said to be read, but not of the agreed shape: unknown, never "nothing waits". The other half stays.
    const good = { task: 5, question: "?", state: "open", since: T0 };
    for (const open of [undefined, {}, [good, null], [good, { task: "6", state: "open" }], [good, { task: 6, state: "odd" }], [good, { state: "open" }]]) {
        const bad = parseFacts(facts({ decisions: { read: true, at: T0, note: "", open } }))!;
        assert.deepEqual([bad.decisions.available, bad.facts.decisions.size, bad.retries.available], [false, 0, true], JSON.stringify(open));
        assert.match(bad.decisions.reason, /unreadable/);
    }
    for (const tasks of [undefined, [], { x: { at: T0 } }, { 5: { at: T0 }, 7: { at: "soon" } }, { 7: null }]) {
        const bad = parseFacts(facts({ retries: { read: true, at: T0, note: "", tasks } }))!;
        assert.deepEqual([bad.retries.available, bad.facts.retries.size, bad.decisions.available], [false, 0, true], JSON.stringify(tasks));
    }
    // A question without a task number is of the agreed shape and belongs to no task.
    const filed = parseFacts(facts({ decisions: { read: true, at: T0, note: "", open: [good, { ...good, task: null }] } }))!;
    assert.deepEqual([filed.decisions.available, [...filed.facts.decisions.keys()]], [true, [5]]);
});

test("a job that failed after its session ended is not a failed session", async () => {
    const after = await one(5, deps([task(5)], [run({ agent_done: true })]));
    assert.deepEqual([after.stage("session").state, after.row.stage, after.row.blocker], ["complete", "start", "its verification failed"]);
    for (const agent_done of [false, null, undefined]) {
        assert.equal((await one(5, deps([task(5)], [run({ agent_done })]))).row.stage, "session");
    }
});

test("waiting_since of a pull request is when the hub saw that wait begin, not the end of the run", async () => {
    const pr = (state: string, ci: string, review: string, stands: unknown) => run({
        state, outcome: "pr_opened", pr: PR, pr_now: { state: "OPEN", ci, review, failing: [], checked: T0 + 900 }, pr_stands: stands });
    const since = async (r: Record<string, unknown>) => { const { row } = await one(5, deps([task(5, "in_progress")], [r])); return [row.stage, row.waiting_since]; };
    const at = (stage: string) => ({ stage, since: T0 + 500, checked: T0 + 900 });
    assert.deepEqual(await since(pr("waiting_review", "passed", "REVIEW_REQUIRED", at("review"))), ["review", iso(T0 + 500)]);
    assert.deepEqual(await since(pr("waiting_review", "passed", "APPROVED", at("review"))), ["merge", iso(T0 + 500)]);
    assert.deepEqual(await since(pr("waiting_ci", "running", "", at("ci"))), ["ci", iso(T0 + 500)]);
    assert.deepEqual(await since(pr("waiting_ci", "failing", "", at("checks_failed"))), ["ci", iso(T0 + 500)]);
    // The hub did not see it begin: CI began when the run pushed; since when it is up for review is not known.
    assert.deepEqual(await since(pr("waiting_ci", "running", "", null)), ["ci", iso(T0 + 60)]);
    assert.deepEqual(await since(pr("waiting_review", "passed", "REVIEW_REQUIRED", null)), ["review", null]);
    assert.deepEqual(await since(pr("waiting_review", "passed", "REVIEW_REQUIRED", at("ci"))), ["review", null]);
});

test("prerequisites: every one counts, a list that is only a part says so, and an archived one keeps its status", async () => {
    const item = (number: number, blocked_by: number[], more: Partial<LookedUpTask> = {}): LookedUpTask =>
        ({ number, found: true, blocked_by, blocked_reasons: [], ...more });
    const many = Array.from({ length: 60 }, (_, i) => 100 + i);
    const said: Record<number, LookedUpTask> = {
        5: item(5, many), 6: item(6, many.slice(0, 50), { more: true }), 7: item(7, [], { more: true }), 8: item(8, [900]),
        900: item(900, [], { archived: true, task: task(900, "in_progress") }),
    };
    const d = deps([5, 6, 7, 8, ...many].map((n) => task(n)), [], facts(), {
        lookupTasks: async (numbers) => numbers.map((n) => said[n] ?? item(n, [])),
    });
    const blocker = async (n: number) => (await one(n, d)).stage("prerequisites");
    assert.match((await blocker(5)).blocker, /^waiting on 60 tasks: #100 \(todo\), .*#109 \(todo\), 50 more$/);
    assert.match((await blocker(6)).blocker, /^waiting on 50 tasks of those listed \(the Tasks API lists only a part of the prerequisites\): /);
    assert.equal((await blocker(7)).state, "unknown");
    assert.equal((await blocker(8)).blocker, "waiting on #900 (in_progress, archived)");
});

test("a blocked task without an open question waits on the owner, but there is no question to answer", async () => {
    const cannot = run({ outcome: "cannot", detail: "the agent could not reach the repo", state_note: "the agent could not reach the repo" });
    const d = deps([task(5, "blocked")], [cannot]);
    const { row } = await one(5, d);
    assert.deepEqual([row.stage, row.waiting_on_owner, row.waiting_on_owner_decision], ["session", true, false]);
    const { summary } = await getTaskFlow({}, d);
    assert.deepEqual([summary.waiting_on_owner, summary.waiting_on_owner_decision, summary.waiting_on_owner_decision_total], [[5], [], 0]);
    // The desk could not be read: not known, never "none".
    const unread = (await getTaskFlow({}, deps([task(5, "blocked")], [cannot], null))).summary;
    assert.deepEqual([unread.waiting_on_owner_decision, unread.waiting_on_owner_decision_total], [null, null]);
});
