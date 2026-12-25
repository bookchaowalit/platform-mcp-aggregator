/**
 * Per-task flow state and blocker read model for the owner's agent tasks (task #677).
 *
 * Read only. It joins what this server can already reach and never starts, retries or changes anything:
 *   - the task itself (Tasks API, the same store as `list_tasks`): status, tags, title;
 *   - for one task asked for by number, the hub's targeted runner (`run_task_now`'s reader, SOLO_AGENT_TASK_RUNNER)
 *     asked as a dry run: whether the task would start and, if not, why (prerequisites, quota, host, pause, pull
 *     request). It fills only the sources the observations below did not give;
 *   - the hub's observations of the agent loop for that task (prerequisites, loop run, agent session, pull
 *     request, CI, review, fix job, owner decision), read from the JSON snapshot or reader that
 *     SOLO_AGENT_TASK_FLOW names. This repository does not know where the hub is and does not collect these
 *     itself: a `.json` file is read as it is, any other file is run with `--json` and must print the same JSON.
 *
 * Nothing is guessed. A stage with no observation is `unknown` when its source was not available and
 * `not_started` only when the source was read and has no record. A loop run that exited cleanly is not a
 * finished task: only the task's own status `done` completes the flow, and a clean exit without work is `skipped`.
 */
import { execFile as nodeExecFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { isAbsolute } from "path";
import { z } from "zod";
import { MAX_TASK } from "./task-run.js";
import type { TaskRecord } from "./task-store.js";

export const TASK_FLOW_SCHEMA = "solo-empire.task-flow.v1";
export const OBSERVATIONS_SCHEMA = "solo-empire.task-flow-observations.v1";

export const STATES = ["not_started", "ready", "running", "waiting", "failed", "skipped", "complete", "unknown"] as const;
export type State = (typeof STATES)[number];
/** Milestones in flow order. `fix` and `owner_decision` apply only to a task that has such a record. */
export const STAGES = ["prerequisites", "start", "session", "pull_request", "ci", "review", "fix", "owner_decision", "merge", "done"] as const;
export type StageName = (typeof STAGES)[number];
/** The upstream read sources; `tasks` is this server's own Tasks API read. */
export const SOURCES = ["tasks", "prerequisites", "loop_runs", "sessions", "pull_requests", "ci", "reviews", "fixes", "decisions"] as const;
export type SourceName = (typeof SOURCES)[number];
const STAGE_SOURCE: Record<StageName, SourceName> = {
    prerequisites: "prerequisites", start: "loop_runs", session: "sessions", pull_request: "pull_requests", ci: "ci",
    review: "reviews", fix: "fixes", owner_decision: "decisions", merge: "pull_requests", done: "tasks",
};

export type Evidence = { label: string; ref: string };
export type Stage = {
    stage: StageName;
    state: State;
    applicable: boolean;
    source: SourceName;
    blocker: string;
    /** Who or what must act next for this stage to move; empty when nothing is waited for. */
    actor: string;
    waiting_since: string | null;
    last_observed: string | null;
    next_retry: string | null;
    evidence: Evidence[];
};
export type TaskFlow = {
    task: number;
    title: string;
    task_status: string | null;
    state: State;
    /** The stage that decides `state`; null when the flow is complete or nothing is known. */
    stage: StageName | null;
    blocker: string;
    blocker_source: SourceName | null;
    actor: string;
    waiting_since: string | null;
    last_observed: string | null;
    next_retry: string | null;
    milestones: { completed: number; total: number; unknown: number };
    run_id: string | null;
    session_id: string | null;
    pr: string | null;
    stages?: Stage[];
};
/** `only_task`: the source was read for that one task only (the runner's dry run), not for the other tasks. */
export type SourceStatus = { available: boolean; observed_at: string | null; reason: string; only_task?: number };

// ---------- sanitizing what upstream gave ----------

const SECRET = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})|((?:token|secret|password|passwd|api[_-]?key|authorization)\s*[=:]\s*(?:(?:bearer|basic|token)\s+)?|\b(?:bearer|basic)\s+)\S+/gi;

/** Plain bounded text: no control characters, nothing that looks like a key, at most `limit` characters. */
export function clean(value: unknown, limit = 300): string {
    if (typeof value !== "string") return "";
    return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/ {2,}/g, " ").replace(SECRET, (_m, _key, label) => `${label ?? ""}[redacted]`).trim().slice(0, limit);
}
const time = (value: unknown): string | null => {
    if (typeof value !== "string" || value.length > 40) return null;
    const at = new Date(value);
    return Number.isNaN(at.getTime()) ? null : at.toISOString();
};
/** Only an https link without credentials is passed on as evidence. */
const link = (value: unknown): string => {
    if (typeof value !== "string" || value.length > 300) return "";
    try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password ? url.origin + url.pathname : "";
    } catch {
        return "";
    }
};
const id = (value: unknown): string | null => (typeof value === "string" && /^[\w.:-]{1,80}$/.test(value) ? value : typeof value === "number" && Number.isInteger(value) ? String(value) : null);
const rec = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const taskNumbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= MAX_TASK).slice(0, 20) : []);

// ---------- reading the observations ----------

export type Observations = { sources: Record<SourceName, SourceStatus>; tasks: Map<number, Record<string, unknown>> };
export type FlowDeps = {
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    readFile?: (path: string) => string;
    exec?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
    /** The agent tasks as the Tasks API has them; throws when it cannot be read. */
    listTasks?: () => Promise<FlowTask[]>;
    /** The Tasks API's dependencies and blocker reasons of up to 100 numbers (as `get_tasks` gives them); throws when it cannot be read. */
    lookupTasks?: (numbers: number[]) => Promise<LookedUpTask[]>;
    /** The hub's targeted runner asked as a dry run about one task (it starts nothing); throws or answers `unavailable` when it cannot be asked. */
    askRunner?: (task: number) => Promise<RunnerAnswer>;
    now?: () => Date;
};
export type RunnerAnswer = { outcome: string; blocker: string; run: Record<string, unknown>; waiting_on?: number[] };
export type FlowTask = Pick<TaskRecord, "id" | "title" | "status" | "tags" | "updated_at"> & { blocked_reasons?: string[] };
/** One found number of the Tasks API's lookup: `blocked_by` are the unfinished tasks it waits for. */
export type LookedUpTask = { number: number; found: boolean; blocked_by: number[]; blocked_reasons: string[] };

const READ_TIMEOUT_MS = 30_000;
function execFile(file: string, args: string[], timeoutMs: number): Promise<string> {
    return new Promise((done, fail) => {
        nodeExecFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? fail(error) : done(stdout)));
    });
}

const noSources = (reason: string): Record<SourceName, SourceStatus> =>
    Object.fromEntries(SOURCES.map((s) => [s, { available: false, observed_at: null, reason }])) as Record<SourceName, SourceStatus>;

export const MAX_OBSERVED_TASKS = 2000;

/** The hub's observations as given (any JSON value); every source it does not report as read stays unavailable. */
export function parseObservations(got: unknown): Observations {
    const doc = rec(got);
    if (!doc || doc.schema !== OBSERVATIONS_SCHEMA) {
        return { sources: noSources(`the task flow observations are not ${OBSERVATIONS_SCHEMA}`), tasks: new Map() };
    }
    const sources = noSources("the task flow observations do not include this source");
    const given = rec(doc.sources) ?? {};
    for (const name of SOURCES) {
        const s = rec(given[name]);
        if (!s) continue;
        sources[name] = s.available === true
            ? { available: true, observed_at: time(s.observed_at) ?? time(doc.observed_at), reason: "" }
            : { available: false, observed_at: time(s.observed_at), reason: clean(s.reason) || "the source reported that it could not be read" };
    }
    const tasks = new Map<number, Record<string, unknown>>();
    // Too many rows to pass on: nothing is read, so no state is concluded from a cut list.
    if (Array.isArray(doc.tasks) && doc.tasks.length > MAX_OBSERVED_TASKS) {
        return { sources: noSources(`the task flow observations hold more than ${MAX_OBSERVED_TASKS} tasks and were not read`), tasks: new Map() };
    }
    for (const row of Array.isArray(doc.tasks) ? doc.tasks : []) {
        const r = rec(row);
        if (r && Number.isInteger(r.task) && (r.task as number) >= 1 && (r.task as number) <= MAX_TASK) tasks.set(r.task as number, r);
    }
    return { sources, tasks };
}

export async function readObservations(deps: FlowDeps = {}): Promise<Observations> {
    const env = deps.env ?? process.env;
    const path = (env.SOLO_AGENT_TASK_FLOW ?? "").trim();
    const none = (reason: string): Observations => ({ sources: noSources(reason), tasks: new Map() });
    if (!path) return none("the hub's task flow observations are not set up for this server (SOLO_AGENT_TASK_FLOW)");
    if (!isAbsolute(path) || !(deps.exists ?? existsSync)(path)) return none("nothing is installed where SOLO_AGENT_TASK_FLOW points");
    let raw: string;
    try {
        raw = path.endsWith(".json")
            ? (deps.readFile ?? ((p) => readFileSync(p, "utf-8")))(path)
            : await (deps.exec ?? execFile)(env.PYTHON || "python3", [path, "--json"], READ_TIMEOUT_MS);
    } catch {
        return none("the hub's task flow observations could not be read");
    }
    try {
        return parseObservations(JSON.parse(raw));
    } catch {
        return none("the hub's task flow observations are not JSON");
    }
}

/**
 * What a dry-run answer of the hub's targeted runner says about one task, as observation records, and the sources it
 * stands for. Only what the answer states: an outcome that says nothing about a source leaves that source unread.
 */
export function runnerObservation(answer: RunnerAnswer, at: string): { obs: Record<string, unknown>; read: SourceName[] } {
    const reason = clean(answer.blocker);
    // `observed_at`, not `at` or `since`: when the wait began is not known from a dry run, so `waiting_since` stays null.
    const loop = (outcome: string) => ({ outcome, reason, observed_at: at });
    const url = link(answer.run?.pr);
    switch (answer.outcome) {
        // Every check of a real run passed: the prerequisites are met and the loop has no run for the task.
        case "eligible":
            return { obs: { prerequisites: { waiting_on: [], observed_at: at } }, read: ["prerequisites", "loop_runs"] };
        case "waiting_prerequisites": {
            // Only a whole, valid list names the tasks: a longer or malformed one is not cut, the runner's blocker stands.
            const given = Array.isArray(answer.waiting_on) ? answer.waiting_on : [];
            const waiting = given.length <= 20 && taskNumbers(given).length === given.length ? taskNumbers(given) : [];
            return waiting.length
                ? { obs: { prerequisites: { waiting_on: waiting, observed_at: at }, loop_run: loop("waiting_prerequisites") }, read: ["prerequisites", "loop_runs"] }
                : { obs: { loop_run: loop("waiting_prerequisites") }, read: ["loop_runs"] };
        }
        case "quota_exhausted": case "host_unavailable": case "runner_paused": case "blocked":
            return { obs: { loop_run: loop(answer.outcome) }, read: ["loop_runs"] };
        case "already_running":
            return { obs: { loop_run: loop("started") }, read: ["loop_runs"] };
        case "waiting_pr": case "already_completed":
            // Without the pull request's link the answer only repeats the task's own status.
            return url
                ? { obs: { loop_run: loop("opened"), pr: { url, state: answer.outcome === "waiting_pr" ? "open" : "merged", observed_at: at } }, read: ["loop_runs", "pull_requests"] }
                : { obs: {}, read: [] };
        default:
            return { obs: {}, read: [] };
    }
}
const SOURCE_RECORD: Partial<Record<SourceName, string>> = { prerequisites: "prerequisites", loop_runs: "loop_run", pull_requests: "pr" };

// ---------- the read model ----------

type StageFacts = Partial<Omit<Stage, "stage" | "source" | "evidence">> & { state: State; evidence?: Array<[string, unknown]> };

function stage(name: StageName, facts: StageFacts): Stage {
    const evidence = (facts.evidence ?? [])
        .map(([label, ref]) => ({ label, ref: link(ref) || (typeof ref === "string" && !/^[a-z]+:\/\//i.test(ref) ? clean(ref, 120) : "") }))
        .filter((e) => e.ref);
    return {
        stage: name, state: facts.state, applicable: facts.applicable ?? true, source: STAGE_SOURCE[name],
        blocker: clean(facts.blocker), actor: clean(facts.actor, 120), waiting_since: facts.waiting_since ?? null,
        last_observed: facts.last_observed ?? null, next_retry: facts.next_retry ?? null, evidence,
    };
}

/** The runner's quota blocker when a task used its two tries without a pull request: somebody must act. */
const TWO_TRIES_USED = /\btried twice\b|\btwo tries\b/i;

const OBSERVED: Record<string, SourceName> = {
    prerequisites: "prerequisites", loop_run: "loop_runs", session: "sessions", pr: "pull_requests", ci: "ci", review: "reviews",
    fix: "fixes", decision: "decisions",
};
/** Only the observations whose source was read: a record beside a source reported unreadable is not trusted. */
function usable(obs: Record<string, unknown> | undefined, sources: Record<SourceName, SourceStatus>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(obs ?? {}).filter(([key]) => OBSERVED[key] && sources[OBSERVED[key]].available));
}

/** One task's stages from its task record (undefined: the Tasks API has no such task or was not read) and its observations. */
export function buildStages(
    task: FlowTask | undefined, obs: Record<string, unknown> | undefined, sources: Record<SourceName, SourceStatus>,
    statusOf: (n: number) => string | undefined = () => undefined,
): Stage[] {
    const o = usable(obs, sources);
    /** The state of a stage nothing was observed for: unknown unless its source was read. */
    const absent = (name: StageName, applicable = true): Stage => {
        const src = sources[STAGE_SOURCE[name]];
        return stage(name, src.available
            ? { state: "not_started", applicable, last_observed: src.observed_at }
            : { state: "unknown", applicable, blocker: `no data: ${src.reason}` });
    };
    const seen = (r: Record<string, unknown>, name: StageName) => time(r.observed_at) ?? time(r.at) ?? sources[STAGE_SOURCE[name]].observed_at;
    const out: Stage[] = [];

    const pre = rec(o.prerequisites);
    if (!pre) out.push(absent("prerequisites"));
    // A missing or malformed list is not "nothing to wait for".
    else if (!Array.isArray(pre.waiting_on) || pre.waiting_on.length > 20 || taskNumbers(pre.waiting_on).length !== pre.waiting_on.length) {
        out.push(stage("prerequisites", { state: "unknown", blocker: "the prerequisites source gave no readable waiting_on list", last_observed: seen(pre, "prerequisites") }));
    } else {
        const waiting = taskNumbers(pre.waiting_on);
        out.push(stage("prerequisites", waiting.length
            ? {
                state: "waiting", actor: `tasks ${waiting.map((n) => `#${n}`).join(", ")}`, waiting_since: time(pre.since), last_observed: seen(pre, "prerequisites"),
                blocker: `waiting on ${waiting.map((n) => `#${n} (${statusOf(n) ?? "status unknown"})`).join(", ")}`,
            }
            : { state: "complete", last_observed: seen(pre, "prerequisites") }));
    }
    const prerequisitesMet = out[0].state === "complete";

    const loop = rec(o.loop_run);
    if (!loop) {
        const none = absent("start");
        // Ready is a fact, not a guess: prerequisites are met, the loop was read and has no run, the task is still todo.
        out.push(none.state === "not_started" && prerequisitesMet && task?.status === "todo" ? { ...none, state: "ready", actor: "the agent-tasks loop" } : none);
    } else {
        const outcome = typeof loop.outcome === "string" ? loop.outcome : "";
        const reason = clean(loop.reason);
        const common = { last_observed: seen(loop, "start"), evidence: [["loop log", loop.log], ["run", loop.url]] as Array<[string, unknown]> };
        const wait = (actor: string, fallback: string): StageFacts => ({
            ...common, state: "waiting", actor, blocker: reason || fallback, waiting_since: time(loop.since) ?? time(loop.at), next_retry: time(loop.next_retry),
        });
        const facts: StageFacts =
            outcome === "started" || outcome === "opened" ? { ...common, state: "complete" }
            : outcome === "failed" ? { ...common, state: "failed", blocker: reason || "the loop run failed", actor: "the agent-tasks loop (next run) or the owner", next_retry: time(loop.next_retry) }
            // The loop ended without an error and did not do this task: that is skipped work, not a finished task.
            : outcome === "skipped" || outcome === "no_change" ? { ...common, state: "skipped", blocker: reason || "the loop exited without doing this task", actor: "the agent-tasks loop (next run) or the owner", next_retry: time(loop.next_retry) }
            : outcome === "quota_exhausted" ? (TWO_TRIES_USED.test(reason)
                ? wait("the owner (the task's two tries are used up)", "the task was tried twice without a pull request")
                : wait("the run quota (resets by itself)", "the loop's run quota is used up"))
            : outcome === "host_unavailable" ? wait("the host must come back online", "the host that runs agent tasks is not reachable")
            : outcome === "runner_paused" ? wait("the owner (resume the loop)", "the agent-tasks loop is paused")
            : outcome === "blocked" ? wait("the owner", "the loop refused this task")
            // The prerequisites stage names the tasks when it was read; when it was not, this is the known wait and its blocker.
            : outcome === "waiting_prerequisites" ? (out[0].state === "waiting"
                ? { ...common, state: "not_started", blocker: reason || "the loop is waiting for the prerequisites", waiting_since: time(loop.since) ?? time(loop.at), next_retry: time(loop.next_retry) }
                : wait("the prerequisite tasks", "the loop is waiting for the prerequisites"))
            : { ...common, state: "unknown", blocker: "the loop reported an outcome this read model does not know" };
        out.push(stage("start", facts));
    }

    const session = rec(o.session);
    if (!session) out.push(absent("session"));
    else {
        const s = typeof session.state === "string" ? session.state : "";
        const last = time(session.last_activity);
        const common = { last_observed: last ?? seen(session, "session"), evidence: [["session", session.url]] as Array<[string, unknown]> };
        const reason = clean(session.reason);
        out.push(stage("session",
            s === "running" ? { ...common, state: "running" }
            : s === "ended" ? { ...common, state: "complete" }
            : s === "failed" ? { ...common, state: "failed", blocker: reason || "the agent session failed", actor: "the agent-tasks loop (next run) or the owner" }
            : s === "waiting" ? { ...common, state: "waiting", blocker: reason || "the agent session is waiting for an answer", actor: "the owner", waiting_since: time(session.waiting_since) ?? last }
            : s === "stalled" ? {
                ...common, state: "waiting", actor: "the owner or the loop must restart the session", waiting_since: time(session.waiting_since) ?? last,
                blocker: reason || `the agent session is stalled: no activity ${last ? `since ${last}` : "on record"}`,
            }
            : { ...common, state: "unknown", blocker: "the session source reported a state this read model does not know" }));
    }

    const pr = rec(o.pr);
    const prLink: Array<[string, unknown]> = pr ? [["pull request", pr.url]] : [];
    const prState = pr && typeof pr.state === "string" ? pr.state : "";
    if (!pr) out.push(absent("pull_request"));
    else {
        out.push(stage("pull_request",
            prState === "open" || prState === "merged" ? { state: "complete", last_observed: seen(pr, "pull_request"), evidence: prLink }
            : prState === "closed" ? { state: "failed", blocker: "the pull request was closed without merging", actor: "the owner", last_observed: seen(pr, "pull_request"), evidence: prLink }
            : { state: "unknown", blocker: "the pull request source reported a state this read model does not know", evidence: prLink }));
    }

    const ci = rec(o.ci);
    if (!ci) out.push(absent("ci"));
    else {
        const failing = Array.isArray(ci.failing) ? ci.failing.map((c) => clean(c, 80)).filter(Boolean).slice(0, 10) : [];
        const common = { last_observed: seen(ci, "ci"), evidence: [["checks", ci.url]] as Array<[string, unknown]> };
        out.push(stage("ci",
            ci.state === "passed" ? { ...common, state: "complete" }
            : ci.state === "pending" ? { ...common, state: "waiting", blocker: "CI checks are still running", actor: "CI", waiting_since: time(ci.since) }
            : ci.state === "failed" ? { ...common, state: "failed", blocker: failing.length ? `failing checks: ${failing.join(", ")}` : "CI checks failed", actor: "the fix job or the owner" }
            : { ...common, state: "unknown", blocker: "the CI source reported a state this read model does not know" }));
    }

    const review = rec(o.review);
    if (!review) out.push(absent("review"));
    else {
        const reason = clean(review.reason);
        const common = { last_observed: seen(review, "review"), evidence: [["review", review.url]] as Array<[string, unknown]> };
        out.push(stage("review",
            review.state === "passed" ? { ...common, state: "complete" }
            : review.state === "pending" ? { ...common, state: "waiting", blocker: reason || "the review has not run yet", actor: "the reviewer", waiting_since: time(review.since) }
            : review.state === "hold" ? { ...common, state: "waiting", blocker: reason || "the pull request is held for the owner", actor: "the owner", waiting_since: time(review.since) }
            : review.state === "findings" ? { ...common, state: "failed", blocker: reason || "the review found something to fix", actor: "the fix job or the owner" }
            : { ...common, state: "unknown", blocker: "the review source reported a state this read model does not know" }));
    }

    const fix = rec(o.fix);
    if (!fix) out.push({ ...absent("fix", false), blocker: sources.fixes.available ? "" : `no data: ${sources.fixes.reason}` });
    else {
        const tries = Number.isInteger(fix.attempts) && Number.isInteger(fix.max) ? ` (attempt ${fix.attempts} of ${fix.max})` : "";
        const reason = clean(fix.reason);
        const common = { last_observed: seen(fix, "fix"), evidence: [["fix log", fix.log]] as Array<[string, unknown]> };
        out.push(stage("fix",
            fix.state === "done" ? { ...common, state: "complete" }
            : fix.state === "running" ? { ...common, state: "running", blocker: `a fix job is running${tries}` }
            : fix.state === "waiting" ? { ...common, state: "waiting", blocker: (reason || "the next fix job is waiting for its turn") + tries, actor: "the fix job (next run)", waiting_since: time(fix.since), next_retry: time(fix.next_retry) }
            : fix.state === "failed" ? { ...common, state: "failed", blocker: (reason || "the fix job could not fix it") + tries, actor: "the owner" }
            : { ...common, state: "unknown", blocker: "the fix source reported a state this read model does not know" }));
    }

    const decision = rec(o.decision);
    if (!decision) out.push({ ...absent("owner_decision", false), blocker: sources.decisions.available ? "" : `no data: ${sources.decisions.reason}` });
    else {
        const what = `owner decision${id(decision.id) ? ` ${id(decision.id)}` : ""}${clean(decision.title, 120) ? `: ${clean(decision.title, 120)}` : ""}`;
        const common = { last_observed: seen(decision, "owner_decision"), evidence: [["decision", decision.url]] as Array<[string, unknown]> };
        out.push(stage("owner_decision",
            decision.state === "approved" ? { ...common, state: "complete" }
            : decision.state === "waiting" ? { ...common, state: "waiting", blocker: `waiting for ${what}`, actor: "the owner", waiting_since: time(decision.since) }
            : decision.state === "rejected" ? { ...common, state: "failed", blocker: `rejected ${what}`, actor: "the owner" }
            : { ...common, state: "unknown", blocker: "the decision source reported a state this read model does not know" }));
    }

    if (!pr) out.push(absent("merge"));
    else {
        out.push(stage("merge",
            prState === "merged" ? { state: "complete", last_observed: time(pr.merged_at) ?? seen(pr, "merge"), evidence: prLink }
            : prState === "open" ? { state: "not_started", last_observed: seen(pr, "merge"), evidence: prLink }
            : prState === "closed" ? { state: "skipped", blocker: "the pull request was closed without merging", last_observed: seen(pr, "merge"), evidence: prLink }
            : { state: "unknown", blocker: "the pull request source reported a state this read model does not know" }));
    }

    const tasksSeen = sources.tasks.observed_at;
    out.push(stage("done",
        !sources.tasks.available ? { state: "unknown", blocker: `no data: ${sources.tasks.reason}` }
        : !task ? { state: "unknown", blocker: "the Tasks API has no task with this number", last_observed: tasksSeen }
        : task.status === "done" ? { state: "complete", last_observed: time(task.updated_at) ?? tasksSeen }
        : task.status === "cancelled" ? { state: "skipped", blocker: "the task was cancelled", last_observed: tasksSeen }
        : task.status === "blocked" ? { state: "waiting", blocker: task.blocked_reasons?.length ? `the task is marked blocked: ${clean(task.blocked_reasons.join("; "))}` : "the task is marked blocked", actor: "the owner", last_observed: tasksSeen }
        : prState === "merged" ? { state: "waiting", blocker: "the pull request is merged and the task is not marked done", actor: "the agent-tasks loop or the owner", last_observed: tasksSeen }
        : { state: "not_started", last_observed: tasksSeen }));
    return out;
}

const ACTIVE: readonly State[] = ["failed", "waiting", "running"];

/**
 * One task's flow: the furthest stage that is running, waiting or failed decides it; done only by the task's own status.
 * A failure decides until its own source reports otherwise: a finished fix job does not clear it.
 */
export function buildTaskFlow(
    number: number, task: FlowTask | undefined, obs: Record<string, unknown> | undefined,
    sources: Record<SourceName, SourceStatus>, statusOf?: (n: number) => string | undefined,
): TaskFlow & { stages: Stage[] } {
    const stages = buildStages(task, obs, sources, statusOf);
    const applicable = stages.filter((s) => s.applicable);
    const done = stages[stages.length - 1];
    const active = (list: Stage[]) => [...list].reverse().find((s) => ACTIVE.includes(s.state));
    // A failed CI or review decides even over a later waiting stage (a pending review). A fix job still running or
    // waiting is the remedy in progress and decides until it is done.
    const failure = active(applicable.filter((s) => (s.stage === "ci" || s.stage === "review") && s.state === "failed"));
    const remedy = applicable.some((s) => s.stage === "fix" && (s.state === "running" || s.state === "waiting"));
    const decide = (list: Stage[]) => (failure && !remedy ? failure : active(list));
    // "The task is marked blocked" says nothing about why: an observed blocker of an earlier stage is the cause.
    const furthest = task?.status === "blocked" ? decide(applicable.filter((s) => s !== done)) ?? active([done]) : decide(applicable);
    // Observed skipped work (with its reason and retry time) and an observed ready start are facts: a source that
    // was not read does not hide them (`milestones.unknown` still counts the stages without data).
    const current = done.state === "complete" || done.state === "skipped" ? (done.state === "skipped" ? done : undefined)
        : furthest ?? applicable.find((s) => s.state === "skipped") ?? applicable.find((s) => s.state === "ready")
            ?? applicable.find((s) => s.state === "unknown") ?? applicable.find((s) => s.state === "not_started");
    const o = usable(obs, sources);
    const loop = rec(o.loop_run), session = rec(o.session), pr = rec(o.pr);
    const observed = stages.map((s) => s.last_observed).filter((t): t is string => !!t).sort();
    return {
        task: number, title: clean(task?.title, 160), task_status: task?.status ?? null,
        state: done.state === "complete" ? "complete" : current?.state ?? "unknown",
        stage: current?.stage ?? null, blocker: current?.blocker ?? "", blocker_source: current?.blocker ? current.source : null,
        actor: current?.actor ?? "", waiting_since: current?.waiting_since ?? null,
        last_observed: observed[observed.length - 1] ?? null, next_retry: current?.next_retry ?? null,
        // Counted, never estimated: stages that are complete out of the stages that apply; unknown ones are named apart.
        milestones: {
            completed: applicable.filter((s) => s.state === "complete").length, total: applicable.length,
            unknown: applicable.filter((s) => s.state === "unknown").length,
        },
        run_id: id(loop?.run_id), session_id: id(session?.session_id), pr: link(pr?.url) || null,
        stages,
    };
}

export const taskFlowSchema = {
    task: z.number().int().min(1).max(MAX_TASK).optional().describe("One task number: the answer adds every stage of that task"),
    state: z.enum(STATES).optional().describe("Only tasks in this flow state"),
    stage: z.enum(STAGES).optional().describe("Only tasks whose deciding stage is this one"),
    waiting_on_owner: z.boolean().optional().describe("true: only tasks where the owner must act next"),
    run_id: z.string().max(80).optional().describe("Only the task of this loop run id"),
    session_id: z.string().max(80).optional().describe("Only the task of this agent session id"),
    pr: z.string().max(300).optional().describe("Only the task of this pull request (its https URL)"),
    limit: z.number().int().min(1).max(100).default(25),
    offset: z.number().int().min(0).max(100_000).default(0),
};
export const taskFlowInputSchema = z.object(taskFlowSchema).strict();
export type TaskFlowQuery = z.input<typeof taskFlowInputSchema>;

const ownerActs = (flow: TaskFlow) => /\bthe owner\b/.test(flow.actor);

/** The Tasks API's lookup takes at most this many numbers a call (as `get_tasks` does). */
const LOOKUP_BATCH = 100;

/** The Tasks API's dependencies of these numbers, in batches; undefined when it cannot be read (nothing is then taken from it). */
async function readDependencies(numbers: number[], lookup: FlowDeps["lookupTasks"]): Promise<Map<number, LookedUpTask> | undefined> {
    if (!lookup) return undefined;
    const found = new Map<number, LookedUpTask>();
    try {
        for (let i = 0; i < numbers.length; i += LOOKUP_BATCH) {
            for (const item of await lookup(numbers.slice(i, i + LOOKUP_BATCH))) if (item.found) found.set(item.number, item);
        }
    } catch {
        return undefined;
    }
    return found;
}

export async function getTaskFlow(raw: unknown, deps: FlowDeps = {}) {
    const query = taskFlowInputSchema.parse(raw);
    const now = (deps.now ?? (() => new Date()))().toISOString();
    const observations = await readObservations(deps);
    const sources = { ...observations.sources };
    let tasks: FlowTask[] = [];
    try {
        if (!deps.listTasks) throw new Error("no task reader");
        tasks = await deps.listTasks();
        sources.tasks = { available: true, observed_at: now, reason: "" };
    } catch {
        sources.tasks = { available: false, observed_at: null, reason: "the Tasks API could not be read" };
    }
    // The agent's tasks (any agent:* tag) and every task the hub has an observation for.
    const numbers = new Set([...tasks.filter((t) => t.tags.some((tag) => tag.startsWith("agent:"))).map((t) => t.id), ...observations.tasks.keys()]);
    // Dependencies and blocker reasons come from the Tasks API for those numbers, and for the one asked for by number.
    const wanted = [...new Set([...numbers, ...(query.task === undefined ? [] : [query.task])])].sort((a, b) => a - b);
    const dependencies = await readDependencies(wanted, deps.lookupTasks);
    // When the observations give no prerequisites, the Tasks API's dependency list is the source (observed records win per task).
    if (dependencies && !sources.prerequisites.available) sources.prerequisites = { available: true, observed_at: now, reason: "" };
    if (dependencies) {
        tasks = tasks.map((t) => {
            const reasons = dependencies.get(t.id)?.blocked_reasons ?? [];
            return reasons.length ? { ...t, blocked_reasons: reasons } : t;
        });
    }
    /** A task's observations, with the prerequisites of the Tasks API where the observations give none. */
    const withDependencies = (n: number, obs: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
        const item = dependencies?.get(n);
        if (!item || (observations.sources.prerequisites.available && obs?.prerequisites !== undefined)) return obs;
        return { ...obs, prerequisites: { waiting_on: item.blocked_by, observed_at: now } };
    };
    const byNumber = new Map(tasks.map((t) => [t.id, t]));
    // One task asked for by number: what the observations did not give about it is asked of the hub's targeted
    // runner as a dry run. The loop's own record of this task is asked for too, so a task with no run here is not
    // read as ready when the loop has started it. It is read for this task only, so the other tasks keep the sources as they were.
    let askedObs = query.task === undefined ? undefined : withDependencies(query.task, observations.tasks.get(query.task));
    let askedSources = sources;
    const haveAsked = usable(askedObs, sources);
    if (query.task !== undefined && deps.askRunner
        && (["prerequisites", "loop_runs", "pull_requests"] as const).some((s) => !sources[s].available || haveAsked.loop_run === undefined)) {
        try {
            const live = runnerObservation(await deps.askRunner(query.task), now);
            // Only what the observations did not give this task is filled in.
            const missing = live.read.filter((s) => !sources[s].available || haveAsked[SOURCE_RECORD[s]!] === undefined);
            if (missing.length) {
                askedSources = { ...sources, ...Object.fromEntries(missing.filter((s) => !sources[s].available)
                    .map((s) => [s, { available: true, observed_at: now, reason: "", only_task: query.task }])) };
                askedObs = { ...askedObs, ...Object.fromEntries(missing.map((s) => [SOURCE_RECORD[s]!, live.obs[SOURCE_RECORD[s]!]])) };
            }
        } catch {
            // The runner could not be asked: the sources stay as the observations gave them.
        }
    }
    const statusOf = (n: number) => byNumber.get(n)?.status;
    const flowOf = (n: number) => (n === query.task
        ? buildTaskFlow(n, byNumber.get(n), askedObs, askedSources, statusOf)
        : buildTaskFlow(n, byNumber.get(n), withDependencies(n, observations.tasks.get(n)), sources, statusOf));
    const all = [...numbers].sort((a, b) => b - a).map(flowOf);
    // A task asked for by number that is not one of them is answered, and stays out of the summary.
    const asked = query.task !== undefined && !numbers.has(query.task)
        ? [flowOf(query.task)] : [];
    const found = [...all, ...asked].filter((f) => (query.task === undefined || f.task === query.task)
        && (!query.state || f.state === query.state) && (!query.stage || f.stage === query.stage)
        && (query.waiting_on_owner === undefined || ownerActs(f) === query.waiting_on_owner)
        && (!query.run_id || f.run_id === query.run_id) && (!query.session_id || f.session_id === query.session_id)
        && (!query.pr || f.pr === link(query.pr)));
    const page = found.slice(query.offset, query.offset + query.limit);
    return {
        schema: TASK_FLOW_SCHEMA,
        generated_at: now,
        sources: askedSources,
        // The summary counts every task of the read model, whatever the filters and the page.
        summary: {
            tasks: all.length,
            by_state: Object.fromEntries(STATES.map((s) => [s, all.filter((f) => f.state === s).length])),
            waiting_on_owner: all.filter(ownerActs).map((f) => f.task).slice(0, 100),
        },
        matched: found.length,
        offset: query.offset,
        truncated: query.offset + page.length < found.length,
        tasks: page.map(({ stages, ...row }): TaskFlow => (query.task !== undefined ? { ...row, stages } : row)),
    };
}
