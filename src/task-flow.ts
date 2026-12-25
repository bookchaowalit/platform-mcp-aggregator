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
 *     itself: a `.json` file is read as it is, any other file is run with `--json` and must print the same JSON;
 *   - the hub's agent run records (SOLO_AGENT_RUN_RECORDS, `run_records.py list --json --days 7`, schema
 *     solo-empire.agent-run.v1). The newest run of each task (its `task_number`, else a fix run's branch
 *     `agents/task-t<number>`) gives the observations that run states; what a record does not say stays unread.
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
export const RUN_RECORDS_SCHEMA = "solo-empire.agent-run.v1";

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
/** The sources a run record stands for: a read of the run records makes these readable, and no other source. */
const RUN_SOURCES: readonly SourceName[] = ["loop_runs", "sessions", "pull_requests", "ci", "reviews", "fixes"];

export type Evidence = { label: string; ref: string };
export type Stage = {
    stage: StageName;
    state: State;
    applicable: boolean;
    source: SourceName;
    blocker: string;
    /** Who or what must act next for this stage to move; empty when nothing is waited for. */
    actor: string;
    /** true when the owner must act for this stage to move: set where the stage is made, never read from `actor`. */
    owner_action: boolean;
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
    /** true when the owner must act next (see `Stage.owner_action`). */
    waiting_on_owner: boolean;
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
/** A run record's time: seconds since 1970 (as the hub writes them). */
const secTime = (value: unknown): string | null => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
    const at = new Date(value * 1000);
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

/** `covered`: per task, the run sources its newest run unit reads (only tasks with a run unit have an entry). */
export type Observations = {
    sources: Record<SourceName, SourceStatus>; tasks: Map<number, Record<string, unknown>>;
    covered?: Map<number, Partial<Record<SourceName, SourceStatus>>>;
    /** The snapshot document's own time, when it has one. */
    as_of?: string | null;
};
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
/** The run records' window and the most records read (the hub keeps them 30 days; the reader asks for 7). */
export const RUN_RECORDS_WINDOW_DAYS = 7;
const MAX_RUNS = 500;
const RUN_RECORDS_TIMEOUT_MS = 30_000;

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
    return { sources, tasks, as_of: time(doc.as_of) ?? time(doc.generated) ?? time(doc.observed_at) };
}

async function readSnapshot(deps: FlowDeps): Promise<Observations> {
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

/** The task a run record is for: its `task_number`, else a fix run's branch `agents/task-t<number>`; null when neither names one. */
export function runTaskNumber(run: Record<string, unknown>): number | null {
    const direct = run.task_number;
    if (Number.isInteger(direct) && (direct as number) >= 1 && (direct as number) <= MAX_TASK) return direct as number;
    const m = typeof run.branch === "string" ? /^agents\/task-t([1-9]\d*)$/.exec(run.branch) : null;
    const n = m ? Number(m[1]) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= MAX_TASK ? n : null;
}

/** The observation keys a run record gives, and the source each one is read from. */
const RUN_KEYS = ["loop_run", "session", "pr", "ci", "review", "fix"] as const;
const KEY_SOURCE: Record<(typeof RUN_KEYS)[number], SourceName> = {
    loop_run: "loop_runs", session: "sessions", pr: "pull_requests", ci: "ci", review: "reviews", fix: "fixes",
};
const REVIEW_TEXT: Record<string, string> = {
    findings: "the pull request has changes requested",
    pending: "the pull request waits for review",
    passed: "the pull request is approved",
};

/** One run record's observations and the time it was written (the run unit of its task). */
export type RunUnit = { obs: Record<string, unknown>; at: string };

/**
 * What one run record says about its task, as observation records. A record says only what its own fields say:
 * a session exists only with a native link or id (`remote.session` or `remote.url`); the session's running and
 * finished come from `phase` (and `ended`), not from `state`; the review comes from GitHub's review decision in
 * `pr_now.review`; anything not said stays unknown.
 */
export function runObservations(run: Record<string, unknown>, at: string): Record<string, unknown> {
    const state = typeof run.state === "string" ? run.state : "unknown";
    const phase = typeof run.phase === "string" ? run.phase : "";
    const reason = clean(run.state_note) || clean(run.detail);
    const observed = secTime(run.updated) ?? at;
    const remote = rec(run.remote) ?? {};
    const pn = rec(run.pr_now);
    const url = link(run.pr);
    const waiting = state === "waiting_ci" || state === "waiting_review";
    const alive = state === "queued" || state === "starting" || state === "working" || state === "stale";
    const obs: Record<string, unknown> = {};
    if (run.kind === "fix") {
        const fixState = alive ? "running" : waiting || state === "complete" ? "done" : state === "failed" ? "failed" : "unknown";
        obs.fix = { run_id: run.run_id, state: fixState, reason, observed_at: observed };
    } else {
        // A job its own phase says is still working runs its start; the start completes once the phase has moved past working.
        const working = (state === "starting" || state === "working" || state === "stale") && (phase === "starting" || phase === "working");
        const outcome = state === "queued" || working ? "already_running"
            : state === "starting" || state === "working" || state === "stale" ? "started"
            : waiting ? "opened"
            : state === "complete" ? (url ? "opened" : run.outcome === "met_already" ? "met_already" : "unknown")
            : state === "failed" ? "failed" : "unknown";
        obs.loop_run = { run_id: run.run_id, outcome, reason, observed_at: observed };
    }
    const native = !!(remote.session || remote.session_id || link(remote.url));
    if (native) {
        const agentDone = phase === "checking" || phase === "ended" || secTime(run.ended) !== null;
        // An unknown state means the hub cannot tell whether the job is alive: its last phase is then no proof of a running session.
        const sessionState = state === "failed" ? "failed" : state === "stale" ? "stalled" : state === "unknown" ? "unknown"
            : agentDone ? "ended" : phase === "starting" || phase === "working" ? "running" : "unknown";
        obs.session = {
            session_id: id(remote.session_id) ?? id(remote.session), url: remote.url, state: sessionState, last_activity: secTime(run.last_activity),
            reason, observed_at: observed, run_id: run.run_id,
        };
    } else {
        // Queued jobs and headless or print-mode runs have no session to read: the record's own words say why.
        obs.session = { state: "unknown", reason: clean(remote.why) || "the run has no agent session to read", observed_at: observed, run_id: run.run_id };
    }
    if (url) {
        // A merge counts only when the hub says the run is complete (its commit is seen in the merged pull request).
        const prState = pn?.state === "MERGED" && state !== "complete" ? "unknown"
            : pn?.state === "OPEN" ? "open" : pn?.state === "MERGED" ? "merged" : pn?.state === "CLOSED" ? "closed"
            : waiting ? "open" : state === "complete" ? "merged" : "unknown";
        obs.pr = { url, state: prState, reason, observed_at: observed };
        // CI is read only while the pull request is open: a merged one's old failed check is not the flow's blocker.
        if (pn && prState === "open") {
            const ci = pn.ci === "failing" ? "failed" : pn.ci === "running" ? "pending" : pn.ci === "passed" ? "passed" : "unknown";
            obs.ci = { state: ci, failing: Array.isArray(pn.failing) ? pn.failing : [], url, observed_at: observed };
        } else if (!pn && state === "waiting_ci") {
            // Without GitHub's answer the hub's own wait stands: the checks are still running, in its words.
            obs.ci = { state: "pending", reason, url, observed_at: observed };
        }
        const decision = typeof pn?.review === "string" ? pn.review : "";
        const review = decision === "CHANGES_REQUESTED" ? "findings" : decision === "APPROVED" ? "passed"
            : decision === "REVIEW_REQUIRED" ? "pending" : !pn && state === "waiting_review" ? "pending" : "unknown";
        obs.review = { state: review, reason: pn ? (REVIEW_TEXT[review] ?? "") : review === "pending" ? reason : "", url, observed_at: observed };
    }
    return obs;
}

/** The run records of the hub: the newest run of each task as its run unit; undefined when the schema is not the run record's. */
export function parseRunRecords(got: unknown, at: string): Map<number, RunUnit> | undefined {
    const doc = rec(got);
    if (!doc || doc.schema !== RUN_RECORDS_SCHEMA) return undefined;
    const createdOf = (r: Record<string, unknown>) => (typeof r.created === "number" && Number.isFinite(r.created) ? r.created : 0);
    const runs = (Array.isArray(doc.runs) ? doc.runs : []).map(rec).filter((r): r is Record<string, unknown> => r !== undefined)
        .sort((a, b) => createdOf(b) - createdOf(a)).slice(0, MAX_RUNS);
    const units = new Map<number, RunUnit>();
    for (const run of runs) {
        const n = runTaskNumber(run);
        if (n !== null && !units.has(n)) units.set(n, { obs: runObservations(run, at), at: secTime(run.updated) ?? secTime(run.created) ?? at });
    }
    return units;
}

type RunRead = { units: Map<number, RunUnit>; status: SourceStatus };
/** The run records as read; undefined when SOLO_AGENT_RUN_RECORDS is not set up for this server. */
async function readRunRecords(deps: FlowDeps, at: string): Promise<RunRead | undefined> {
    const env = deps.env ?? process.env;
    const path = (env.SOLO_AGENT_RUN_RECORDS ?? "").trim();
    if (!path) return undefined;
    const failed = (reason: string): RunRead => ({ units: new Map(), status: { available: false, observed_at: null, reason } });
    if (!isAbsolute(path) || !(deps.exists ?? existsSync)(path)) return failed("nothing is installed where SOLO_AGENT_RUN_RECORDS points");
    let raw: string;
    try {
        raw = path.endsWith(".json")
            ? (deps.readFile ?? ((p) => readFileSync(p, "utf-8")))(path)
            : await (deps.exec ?? execFile)(env.PYTHON || "python3", [path, "list", "--json", "--days", String(RUN_RECORDS_WINDOW_DAYS)], RUN_RECORDS_TIMEOUT_MS);
    } catch {
        return failed("the hub's run records could not be read");
    }
    let units: Map<number, RunUnit> | undefined;
    try {
        units = parseRunRecords(JSON.parse(raw), at);
    } catch {
        return failed("the hub's run records are not JSON");
    }
    if (!units) return failed(`the hub's run records are not ${RUN_RECORDS_SCHEMA}`);
    return { units, status: { available: true, observed_at: at, reason: "" } };
}

/** Every run source of a task whose run unit stands: read where the unit has its record, else unread (never "not started"). */
const coverAll = (run: Record<string, unknown>, at: string): Partial<Record<SourceName, SourceStatus>> =>
    Object.fromEntries(RUN_KEYS.map((k) => [KEY_SOURCE[k], run[k] !== undefined
        ? { available: true, observed_at: time(rec(run[k])?.observed_at) ?? at, reason: "" }
        : { available: false, observed_at: null, reason: "the newest run of this task does not say this" }]));
/** The run ids a task's chosen run carries (its loop run, its fix run and its session): any of them correlates the task. */
export function runIdsOf(o: Record<string, unknown>): string[] {
    return [rec(o.loop_run)?.run_id, rec(o.fix)?.run_id, rec(o.session)?.run_id].filter((x): x is string => typeof x === "string" && x !== "");
}
/** The latest time a snapshot entry's run records carry (their own `observed_at`), null when none carries one. */
function latestTime(o: Record<string, unknown>): string | null {
    let best: string | null = null;
    for (const v of Object.values(o)) {
        const t = time(rec(v)?.observed_at);
        if (t && (best === null || Date.parse(t) > Date.parse(best))) best = t;
    }
    return best;
}
/** A merged pull request is not overruled by a failed or pending CI or review in the same source. */
function withoutOverruled(o: Record<string, unknown>): Record<string, unknown> {
    if (rec(o.pr)?.state !== "merged") return o;
    const out = { ...o };
    for (const k of ["ci", "review"] as const) {
        const state = rec(out[k])?.state;
        if (state === "failed" || state === "pending") delete out[k];
    }
    return out;
}
/**
 * The time of a snapshot entry: its own observed_at, else the latest time of its run records, else its source's,
 * else the snapshot's own time. Null when none is known.
 */
function snapshotTime(entry: Record<string, unknown>, snapRun: Record<string, unknown>, snapshot: Observations): string | null {
    const own = time(entry.observed_at);
    if (own) return own;
    const records = latestTime(snapRun);
    if (records) return records;
    for (const k of Object.keys(snapRun) as Array<(typeof RUN_KEYS)[number]>) {
        const t = snapshot.sources[KEY_SOURCE[k]].observed_at;
        if (t) return t;
    }
    return snapshot.as_of ?? null;
}

/**
 * The hub's observations: the snapshot or reader, and the run records where they are configured. The run stages of a task
 * come from exactly one source: the newer of its newest run record and its snapshot entry; with no time at all the run
 * record wins. Prerequisites and owner decisions always come from the snapshot. A run record makes its sources readable
 * for its task only (`covered`); a task whose snapshot entry stands keeps the snapshot's own status.
 */
export async function readObservations(deps: FlowDeps = {}): Promise<Observations> {
    const at = (deps.now ?? (() => new Date()))().toISOString();
    const snapshot = await readSnapshot(deps);
    const runs = await readRunRecords(deps, at);
    if (!runs) {
        // The same guard as with run records: a merged pull request is not overruled by a failed or pending CI or review.
        return { ...snapshot, tasks: new Map([...snapshot.tasks].map(([n, o]): [number, Record<string, unknown>] => [n, withoutOverruled(o)])) };
    }
    const sources = { ...snapshot.sources };
    if (!runs.status.available) {
        for (const name of RUN_SOURCES) {
            if (!sources[name].available) sources[name] = { ...sources[name], reason: [sources[name].reason, runs.status.reason].filter(Boolean).join("; ") };
        }
    }
    const tasks = new Map<number, Record<string, unknown>>();
    const covered = new Map<number, Partial<Record<SourceName, SourceStatus>>>();
    const numbers = new Set([...snapshot.tasks.keys(), ...(runs.status.available ? runs.units.keys() : [])]);
    for (const n of numbers) {
        // The snapshot's own records, only from the sources it read.
        const entry = usable(snapshot.tasks.get(n), snapshot.sources);
        const unit = runs.status.available ? runs.units.get(n) : undefined;
        const snapRun = Object.fromEntries(RUN_KEYS.filter((k) => entry[k] !== undefined).map((k) => [k, entry[k]]));
        const other = Object.fromEntries(Object.entries(entry).filter(([k]) => !(RUN_KEYS as readonly string[]).includes(k)));
        const snapAt = Object.keys(snapRun).length > 0 ? snapshotTime(entry, snapRun, snapshot) : null;
        const snapshotStands = !unit || (snapAt !== null && Date.parse(snapAt) > Date.parse(unit.at));
        if (snapshotStands) {
            tasks.set(n, { ...other, ...withoutOverruled(snapRun) });
            continue;
        }
        const run = withoutOverruled(unit.obs);
        tasks.set(n, { ...other, ...run });
        covered.set(n, coverAll(run, unit.at));
    }
    return { sources, tasks, covered };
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
        // A blocked task with its pull request's link: the link and the runner's words are kept. The state is closed only when
        // a source says so; the hub also blocks when GitHub cannot confirm the pull request or the repository or branch differ.
        case "blocked":
            return url
                ? { obs: { loop_run: loop("blocked"), pr: { url, state: "unknown", observed_at: at } }, read: ["loop_runs", "pull_requests"] }
                : { obs: { loop_run: loop("blocked") }, read: ["loop_runs"] };
        case "quota_exhausted": case "host_unavailable": case "runner_paused":
            return { obs: { loop_run: loop(answer.outcome) }, read: ["loop_runs"] };
        // The run is already going: the start is running, not a completed start.
        case "already_running":
            return { obs: { loop_run: loop("already_running") }, read: ["loop_runs"] };
        // The pull request is open and the runner says it waits for checks, review or merge: a waiting start with its blocker.
        case "waiting_pr":
            return url
                ? { obs: { loop_run: loop("waiting_pr"), pr: { url, state: "open", observed_at: at } }, read: ["loop_runs", "pull_requests"] }
                : { obs: { loop_run: loop("waiting_pr") }, read: ["loop_runs"] };
        case "already_completed":
            // Without the pull request's link the answer only repeats the task's own status.
            return url
                ? { obs: { loop_run: loop("opened"), pr: { url, state: "merged", observed_at: at } }, read: ["loop_runs", "pull_requests"] }
                : { obs: {}, read: [] };
        default:
            return { obs: {}, read: [] };
    }
}
const SOURCE_RECORD: Partial<Record<SourceName, string>> = { prerequisites: "prerequisites", loop_runs: "loop_run", pull_requests: "pr" };

// ---------- the read model ----------

type StageFacts = Partial<Omit<Stage, "stage" | "source" | "evidence" | "owner_action">> & { state: State; owner?: boolean; evidence?: Array<[string, unknown]> };

function stage(name: StageName, facts: StageFacts): Stage {
    const evidence = (facts.evidence ?? [])
        .map(([label, ref]) => ({ label, ref: link(ref) || (typeof ref === "string" && !/^[a-z]+:\/\//i.test(ref) ? clean(ref, 120) : "") }))
        .filter((e) => e.ref);
    return {
        stage: name, state: facts.state, applicable: facts.applicable ?? true, source: STAGE_SOURCE[name],
        blocker: clean(facts.blocker), actor: clean(facts.actor, 120), owner_action: facts.owner === true, waiting_since: facts.waiting_since ?? null,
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
        // An automatic retry or a fix job acts next: only the owner's own waits are the owner's (`owner: true`).
        const wait = (actor: string, fallback: string, owner = false): StageFacts => ({
            ...common, state: "waiting", actor, blocker: reason || fallback, waiting_since: time(loop.since) ?? time(loop.at), next_retry: time(loop.next_retry), owner,
        });
        const facts: StageFacts =
            outcome === "started" || outcome === "opened" || outcome === "met_already" ? { ...common, state: "complete" }
            // The run is already going (a queued or starting job): the start is running, not done.
            : outcome === "already_running" ? { ...common, state: "running", blocker: reason || "the loop run for this task is already running" }
            : outcome === "waiting_pr" ? wait("the pull request (checks, review or merge)", "the pull request is waiting for checks, review or merge")
            : outcome === "failed" ? { ...common, state: "failed", blocker: reason || "the loop run failed", actor: "the agent-tasks loop (next run) or the owner", next_retry: time(loop.next_retry) }
            // The loop ended without an error and did not do this task: that is skipped work, not a finished task.
            : outcome === "skipped" || outcome === "no_change" ? { ...common, state: "skipped", blocker: reason || "the loop exited without doing this task", actor: "the agent-tasks loop (next run) or the owner", next_retry: time(loop.next_retry) }
            : outcome === "quota_exhausted" ? (TWO_TRIES_USED.test(reason)
                ? wait("the owner (the task's two tries are used up)", "the task was tried twice without a pull request", true)
                : wait("the run quota (resets by itself)", "the loop's run quota is used up"))
            : outcome === "host_unavailable" ? wait("the host must come back online", "the host that runs agent tasks is not reachable")
            : outcome === "runner_paused" ? wait("the owner (resume the loop)", "the agent-tasks loop is paused", true)
            : outcome === "blocked" ? wait("the owner", "the loop refused this task", true)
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
            : s === "waiting" ? { ...common, state: "waiting", blocker: reason || "the agent session is waiting for an answer", actor: "the owner", waiting_since: time(session.waiting_since) ?? last, owner: true }
            : s === "stalled" ? {
                ...common, state: "waiting", actor: "the owner or the loop must restart the session", waiting_since: time(session.waiting_since) ?? last, owner: true,
                blocker: reason || `the agent session is stalled: no activity ${last ? `since ${last}` : "on record"}`,
            }
            : { ...common, state: "unknown", blocker: reason || "the session source reported a state this read model does not know" }));
    }

    const pr = rec(o.pr);
    const prLink: Array<[string, unknown]> = pr ? [["pull request", pr.url]] : [];
    const prState = pr && typeof pr.state === "string" ? pr.state : "";
    if (!pr) out.push(absent("pull_request"));
    else {
        out.push(stage("pull_request",
            prState === "open" || prState === "merged" ? { state: "complete", last_observed: seen(pr, "pull_request"), evidence: prLink }
            : prState === "closed" ? { state: "failed", blocker: "the pull request was closed without merging", actor: "the owner", last_observed: seen(pr, "pull_request"), evidence: prLink, owner: true }
            : { state: "unknown", blocker: clean(pr.reason) || "the pull request source reported a state this read model does not know", evidence: prLink }));
    }

    const ci = rec(o.ci);
    if (!ci) out.push(absent("ci"));
    else {
        const failing = Array.isArray(ci.failing) ? ci.failing.map((c) => clean(c, 80)).filter(Boolean).slice(0, 10) : [];
        const common = { last_observed: seen(ci, "ci"), evidence: [["checks", ci.url]] as Array<[string, unknown]> };
        out.push(stage("ci",
            ci.state === "passed" ? { ...common, state: "complete" }
            : ci.state === "pending" ? { ...common, state: "waiting", blocker: clean(ci.reason) || "CI checks are still running", actor: "CI", waiting_since: time(ci.since) }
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
            : review.state === "hold" ? { ...common, state: "waiting", blocker: reason || "the pull request is held for the owner", actor: "the owner", waiting_since: time(review.since), owner: true }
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
            : fix.state === "failed" ? { ...common, state: "failed", blocker: (reason || "the fix job could not fix it") + tries, actor: "the owner", owner: true }
            : { ...common, state: "unknown", blocker: "the fix source reported a state this read model does not know" }));
    }

    const decision = rec(o.decision);
    if (!decision) out.push({ ...absent("owner_decision", false), blocker: sources.decisions.available ? "" : `no data: ${sources.decisions.reason}` });
    else {
        const what = `owner decision${id(decision.id) ? ` ${id(decision.id)}` : ""}${clean(decision.title, 120) ? `: ${clean(decision.title, 120)}` : ""}`;
        const common = { last_observed: seen(decision, "owner_decision"), evidence: [["decision", decision.url]] as Array<[string, unknown]> };
        out.push(stage("owner_decision",
            decision.state === "approved" ? { ...common, state: "complete" }
            : decision.state === "waiting" ? { ...common, state: "waiting", blocker: `waiting for ${what}`, actor: "the owner", waiting_since: time(decision.since), owner: true }
            : decision.state === "rejected" ? { ...common, state: "failed", blocker: `rejected ${what}`, actor: "the owner", owner: true }
            : { ...common, state: "unknown", blocker: "the decision source reported a state this read model does not know" }));
    }

    if (!pr) out.push(absent("merge"));
    else {
        out.push(stage("merge",
            prState === "merged" ? { state: "complete", last_observed: time(pr.merged_at) ?? seen(pr, "merge"), evidence: prLink }
            : prState === "open" ? { state: "not_started", last_observed: seen(pr, "merge"), evidence: prLink }
            : prState === "closed" ? { state: "skipped", blocker: "the pull request was closed without merging", last_observed: seen(pr, "merge"), evidence: prLink }
            : { state: "unknown", blocker: clean(pr.reason) || "the pull request source reported a state this read model does not know", evidence: prLink }));
    }

    const tasksSeen = sources.tasks.observed_at;
    out.push(stage("done",
        !sources.tasks.available ? { state: "unknown", blocker: `no data: ${sources.tasks.reason}` }
        : !task ? { state: "unknown", blocker: "the Tasks API has no task with this number", last_observed: tasksSeen }
        : task.status === "done" ? { state: "complete", last_observed: time(task.updated_at) ?? tasksSeen }
        : task.status === "cancelled" ? { state: "skipped", blocker: "the task was cancelled", last_observed: tasksSeen }
        : task.status === "blocked" ? { state: "waiting", blocker: task.blocked_reasons?.length ? `the task is marked blocked: ${clean(task.blocked_reasons.join("; "))}` : "the task is marked blocked", actor: "the owner", last_observed: tasksSeen, owner: true }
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
    // Any open stage the owner must act on decides over a failed CI or review (a failed last fix, a pending decision).
    const ownerOpen = (task?.status === "blocked" ? applicable.filter((s) => s !== done) : applicable).filter((s) => s.owner_action && ACTIVE.includes(s.state));
    const ownerStage = ownerOpen[ownerOpen.length - 1];
    const current = done.state === "complete" || done.state === "skipped" ? (done.state === "skipped" ? done : undefined)
        : ownerStage ?? furthest ?? applicable.find((s) => s.state === "skipped") ?? applicable.find((s) => s.state === "ready")
            // An unknown stage that names a reason beats one that only says "no data" (prerequisites first when all are "no data").
            ?? applicable.find((s) => s.state === "unknown" && !s.blocker.startsWith("no data:")) ?? applicable.find((s) => s.state === "unknown")
            ?? applicable.find((s) => s.state === "not_started");
    const o = usable(obs, sources);
    const loop = rec(o.loop_run), session = rec(o.session), pr = rec(o.pr), fix = rec(o.fix);
    const observed = stages.map((s) => s.last_observed).filter((t): t is string => !!t).sort();
    return {
        task: number, title: clean(task?.title, 160), task_status: task?.status ?? null,
        state: done.state === "complete" ? "complete" : current?.state ?? "unknown",
        stage: current?.stage ?? null, blocker: current?.blocker ?? "", blocker_source: current?.blocker ? current.source : null,
        actor: current?.actor ?? "", waiting_on_owner: current?.owner_action ?? false, waiting_since: current?.waiting_since ?? null,
        last_observed: observed[observed.length - 1] ?? null, next_retry: current?.next_retry ?? null,
        // Counted, never estimated: stages that are complete out of the stages that apply; unknown ones are named apart.
        milestones: {
            completed: applicable.filter((s) => s.state === "complete").length, total: applicable.length,
            unknown: applicable.filter((s) => s.state === "unknown").length,
        },
        run_id: id(loop?.run_id) ?? id(fix?.run_id), session_id: id(session?.session_id), pr: link(pr?.url) || null,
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

/** The Tasks API's lookup takes at most this many numbers a call (as `get_tasks` does). */
const LOOKUP_BATCH = 100;

/**
 * The Tasks API's answer for each of these numbers, found or not, in batches. A batch that cannot be read leaves its
 * numbers unanswered; the others keep their answers.
 */
async function readDependencies(numbers: number[], lookup: FlowDeps["lookupTasks"]): Promise<Map<number, LookedUpTask>> {
    const answered = new Map<number, LookedUpTask>();
    if (!lookup) return answered;
    for (let i = 0; i < numbers.length; i += LOOKUP_BATCH) {
        try {
            for (const item of await lookup(numbers.slice(i, i + LOOKUP_BATCH))) answered.set(item.number, item);
        } catch {
            // This batch is unanswered: its tasks have no dependency answer.
        }
    }
    return answered;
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
    const answers = await readDependencies(wanted, deps.lookupTasks);
    tasks = tasks.map((t) => {
        const item = answers.get(t.id);
        const reasons = item?.found ? item.blocked_reasons : [];
        return reasons.length ? { ...t, blocked_reasons: reasons } : t;
    });
    // Prerequisites are judged per task. The snapshot's own prerequisites are read only when its source was read. Otherwise
    // a task the Tasks API found has its dependency list, and a task it does not know, or could not be asked about, has none:
    // a prerequisites record from an unread source is never used.
    const prerequisitesOf = (n: number): SourceStatus => {
        if (sources.prerequisites.available) return sources.prerequisites;
        const item = answers.get(n);
        return item?.found ? { available: true, observed_at: now, reason: "" }
            : item ? { available: false, observed_at: null, reason: "the Tasks API has no task with this number" }
            : sources.prerequisites;
    };
    // A task with a run unit reads its run sources from that unit only; a task without one keeps the snapshot's status.
    const sourcesOf = (n: number): Record<SourceName, SourceStatus> => ({ ...sources, ...observations.covered?.get(n), prerequisites: prerequisitesOf(n) });
    /** A task's observations, with the prerequisites the Tasks API gives where the snapshot's own source gives none. */
    const withDependencies = (n: number, obs: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
        const item = answers.get(n);
        const dependency = item?.found ? { waiting_on: item.blocked_by, observed_at: now } : undefined;
        if (sources.prerequisites.available) return dependency && obs?.prerequisites === undefined ? { ...obs, prerequisites: dependency } : obs;
        const rest: Record<string, unknown> = { ...obs };
        delete rest.prerequisites;
        return dependency ? { ...rest, prerequisites: dependency } : rest;
    };
    const byNumber = new Map(tasks.map((t) => [t.id, t]));
    // One task asked for by number: what the observations did not give about it is asked of the hub's targeted
    // runner as a dry run. The loop's own record of this task is asked for too, so a task with no run here is not
    // read as ready when the loop has started it. It is read for this task only, so the other tasks keep the sources as they were.
    let askedObs = query.task === undefined ? undefined : withDependencies(query.task, observations.tasks.get(query.task));
    let askedSources = query.task === undefined ? sources : sourcesOf(query.task);
    const haveAsked = usable(askedObs, askedSources);
    if (query.task !== undefined && deps.askRunner
        && (["prerequisites", "loop_runs", "pull_requests"] as const).some((s) => !askedSources[s].available || haveAsked.loop_run === undefined)) {
        try {
            const live = runnerObservation(await deps.askRunner(query.task), now);
            // Only what the observations did not give this task is filled in.
            const missing = live.read.filter((s) => !askedSources[s].available || haveAsked[SOURCE_RECORD[s]!] === undefined);
            if (missing.length) {
                askedSources = { ...askedSources, ...Object.fromEntries(missing.filter((s) => !askedSources[s].available)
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
        : buildTaskFlow(n, byNumber.get(n), withDependencies(n, observations.tasks.get(n)), sourcesOf(n), statusOf));
    const all = [...numbers].sort((a, b) => b - a).map(flowOf);
    // A task asked for by number that is not one of them is answered, and stays out of the summary.
    const asked = query.task !== undefined && !numbers.has(query.task)
        ? [flowOf(query.task)] : [];
    const found = [...all, ...asked].filter((f) => (query.task === undefined || f.task === query.task)
        && (!query.state || f.state === query.state) && (!query.stage || f.stage === query.stage)
        && (query.waiting_on_owner === undefined || f.waiting_on_owner === query.waiting_on_owner)
        && (!query.run_id || runIdsOf(observations.tasks.get(f.task) ?? {}).includes(query.run_id)) && (!query.session_id || f.session_id === query.session_id)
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
            waiting_on_owner: all.filter((f) => f.waiting_on_owner).map((f) => f.task).slice(0, 100),
        },
        matched: found.length,
        offset: query.offset,
        truncated: query.offset + page.length < found.length,
        tasks: page.map(({ stages, ...row }): TaskFlow => (query.task !== undefined ? { ...row, stages } : row)),
    };
}
