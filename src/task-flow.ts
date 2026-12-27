/**
 * Per-task flow state and blocker read model for the owner's agent tasks (task #677).
 *
 * Read only. It joins what this server can already reach and never starts, retries or changes anything:
 *   - the task itself (Tasks API, the same store as `list_tasks`): status, tags, title, and its dependencies by the
 *     same lookup as `get_tasks` (`blocked_by`, the blocker reasons of a task marked blocked);
 *   - the hub's agent run records (SOLO_AGENT_RUN_RECORDS, `run_records.py list --json --days 7`, schema
 *     solo-empire.agent-run.v1). The newest run of each task (its `task_number`, else a fix run's branch
 *     `agents/task-t<number>`) is the one source of that task's run stages: start, session, pull request, CI,
 *     review and fix. The reader command is always run (`run_records.py list --json --days 7`);
 *
 *   - the hub's facts file reader (SOLO_TASK_FLOW_FACTS, `task_flow_facts.py`, schema solo-empire.task-flow-facts.v1):
 *     which tasks wait for the owner's decision, and the earliest time the queue may try a task again.
 *
 * Nothing is guessed. A stage that no source states is `unknown` with the reason it is unknown; `not_started` is only
 * the task's own status or a pull request not yet ready to merge. A loop run that exited cleanly is not a finished task:
 * only the task's own status `done` completes the flow. Whether a task can start now is the loop's own dry run
 * (`loops.run_task` with dry_run), not this read model's.
 */
import { execFile as nodeExecFile } from "child_process";
import { existsSync } from "fs";
import { isAbsolute } from "path";
import { z } from "zod";
import { MAX_TASK } from "./task-run.js";
import type { TaskRecord } from "./task-store.js";

export const TASK_FLOW_SCHEMA = "solo-empire.task-flow.v1";
export const RUN_RECORDS_SCHEMA = "solo-empire.agent-run.v1";
export const FACTS_SCHEMA = "solo-empire.task-flow-facts.v1";

// No `ready` state: only the targeted runner's dry run could say a task may start now, and that answer is not read here.
export const STATES = ["not_started", "running", "waiting", "failed", "skipped", "complete", "unknown"] as const;
export type State = (typeof STATES)[number];
/** Milestones in flow order. `fix` applies only to a task whose newest run is a fix run. */
export const STAGES = ["prerequisites", "start", "session", "pull_request", "ci", "review", "fix", "owner_decision", "merge", "done"] as const;
export type StageName = (typeof STAGES)[number];
/** The read sources: `tasks` and `prerequisites` come from the Tasks API, the rest from the run records. */
export const SOURCES = ["tasks", "prerequisites", "loop_runs", "sessions", "pull_requests", "ci", "reviews", "fixes", "decisions", "retries"] as const;
export type SourceName = (typeof SOURCES)[number];
const STAGE_SOURCE: Record<StageName, SourceName> = {
    prerequisites: "prerequisites", start: "loop_runs", session: "sessions", pull_request: "pull_requests", ci: "ci",
    review: "reviews", fix: "fixes", owner_decision: "decisions", merge: "pull_requests", done: "tasks",
};
/** The sources a run record gives: a read of the run records makes these readable, and no other source. */
const RUN_SOURCES: readonly SourceName[] = ["loop_runs", "sessions", "pull_requests", "ci", "reviews", "fixes"];
/** Without the hub's facts the stage and the retry time say so instead of being guessed. */
const FACTS_REASON = "the hub's task flow facts are not set up for this server (SOLO_TASK_FLOW_FACTS)";
/** What an absent run record means: the window the run records cover, not a proof that the task has no run. */
const NO_RUN_REASON = "no run of this task in the run records: they cover the last 7 days, this host only, and at most 500 records";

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
    last_observed: string | null;
    /** When the wait began, only where a source states it (see docs/TASK-FLOW-READ-MODEL.md); else null. */
    waiting_since: string | null;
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
    /** true when an open question on the decision desk waits for the owner; null when the desk could not be read. False says only that there is no question to answer now. */
    waiting_on_owner_decision: boolean | null;
    last_observed: string | null;
    /** The earliest time the queue may try the task again (in the past: at its next look); null when it will not, or it is not known. */
    next_retry: string | null;
    waiting_since: string | null;
    milestones: { completed: number; total: number; unknown: number };
    run_id: string | null;
    session_id: string | null;
    pr: string | null;
    stages?: Stage[];
};
export type SourceStatus = { available: boolean; observed_at: string | null; reason: string };

// ---------- sanitizing what upstream gave ----------

const SECRET = /(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,})|((?:token|secret|password|passwd|api[_-]?key|authorization)\s*[=:]\s*(?:(?:bearer|basic|token)\s+)?|\b(?:bearer|basic)\s+)\S+/gi;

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
/** Only an https link without credentials is passed on as a link. */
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
const taskNumbers = (value: unknown): number[] => (Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= MAX_TASK) : []);

// ---------- reading the observations ----------

/**
 * What the read sources say, and per task the run sources its newest run unit reads (`covered`; only tasks with a run unit
 * have an entry). `tasks` holds each task's observation records, from its run unit only.
 */
export type Decision = { question: string; state: "open" | "answered"; since: string | null };
export type Facts = { decisions: Map<number, Decision>; page: string; retries: Map<number, string> };
export type Observations = {
    facts?: Facts;
    sources: Record<SourceName, SourceStatus>; tasks: Map<number, Record<string, unknown>>;
    covered?: Map<number, Partial<Record<SourceName, SourceStatus>>>;
};
export type FlowDeps = {
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    exec?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
    /** The agent tasks as the Tasks API has them; throws when it cannot be read. */
    listTasks?: () => Promise<FlowTask[]>;
    /** The Tasks API's dependencies and blocker reasons of up to 100 numbers (as `get_tasks` gives them); throws when it cannot be read. */
    lookupTasks?: (numbers: number[]) => Promise<LookedUpTask[]>;
    now?: () => Date;
};
export type FlowTask = Pick<TaskRecord, "id" | "title" | "status" | "tags" | "updated_at"> & { blocked_reasons?: string[] };
/** One found number of the Tasks API's lookup: `blocked_by` are the unfinished tasks it waits for. */
export type LookedUpTask = {
    number: number; found: boolean; blocked_by: number[]; blocked_reasons: string[]; task?: FlowTask;
    /** The task is archived: no list holds it. */
    archived?: boolean;
    /** The Tasks API has more dependencies than it listed, so more may be unfinished than `blocked_by` names. */
    more?: boolean;
};

function execFile(file: string, args: string[], timeoutMs: number): Promise<string> {
    return new Promise((done, fail) => {
        nodeExecFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => (error ? fail(error) : done(stdout)));
    });
}

/** The run records' window and the most records read (the hub keeps them 30 days; the reader asks for 7). */
export const RUN_RECORDS_WINDOW_DAYS = 7;
const MAX_RUNS = 500;
/** The hub's own PR lookup takes up to 30 s plus one 12 s call; the reader waits as long. */
const RUN_RECORDS_TIMEOUT_MS = 60_000;
/** The hub's run outcomes whose result is a pull request. */
const OPENED = new Set(["pr_opened", "fix_pushed", "pr_described"]);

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
 * the hub's `state` decides whether the job is live (whatever its phase) and whether the pull request is waiting;
 * a session exists only with a native link or id; the session's running and finished come from `phase` (and `ended`);
 * the review and the CI come from GitHub's answer in `pr_now`, and where that answer is empty or unknown, from the
 * wait the hub's state names. Anything not said stays unknown.
 */
export function runObservations(run: Record<string, unknown>, at: string): Record<string, unknown> {
    const v = viewOfRun(run, at);
    const obs: Record<string, unknown> = {};
    if (v.documentSaved) obs.document_saved = { observed_at: v.observed };
    if (run.kind === "fix") obs.fix = fixObservation(v);
    else obs.loop_run = loopRunObservation(v);
    obs.session = sessionObservation(v);
    if (v.url) {
        const pr = prObservation(v);
        obs.pr = pr;
        // CI is read only while the pull request is open: a merged one's old failed check is not the flow's blocker.
        if (pr.state === "open" && (v.pn || v.state === "waiting_ci")) obs.ci = ciObservation(v);
        obs.review = reviewObservation(v);
    }
    return obs;
}

/** What one run record says, worked out once; each rule below reads only the parts it needs. */
type RunView = {
    run: Record<string, unknown>;
    state: string;
    phase: string;
    reason: string;
    observed: string;
    remote: Record<string, unknown>;
    pn: Record<string, unknown> | undefined;
    /** PR, CI and review are observed when GitHub was asked (pr_now.checked); run.updated is only for the run's own stages. */
    checked: string;
    url: string;
    waiting: boolean;
    /** Since when the pull request stands so, as the hub saw it change: the run's end is only when the job let go of it. */
    standsSince: (stage: string) => string | null;
    /** A job working now is queued, starting or working, whatever its phase (checking and pushing included). */
    working: boolean;
    /** A stale job is not working: it stopped reporting, and never gives a running stage. */
    stale: boolean;
    /** The run's end is when it pushed: the wait for CI began then, unless the hub saw it begin again later (`pr_stands`). */
    endedAt: string | null;
    /** When the job was over, or last heard from: what it left behind is not newer than this. */
    overAt: string | null;
    /** The session ended (phase checking or ended): a job that stopped reporting after that is not a stalled session. */
    agentDone: boolean;
    stoppedWhileChecking: boolean;
    /** A stale job's wait names what it stopped doing, and when it was last heard from. */
    stopText: string;
    stoppedAt: string | null;
    native: boolean;
    opened: boolean;
    /** A checked document result is an explicit non-PR outcome, not an inference from a missing PR. */
    documentSaved: boolean;
    /** The hub calls a run failed when its pull request was closed without merging: the failure belongs to the pull request. */
    closed: boolean;
};

function viewOfRun(run: Record<string, unknown>, at: string): RunView {
    const state = typeof run.state === "string" ? run.state : "unknown";
    const phase = typeof run.phase === "string" ? run.phase : "";
    const remote = rec(run.remote) ?? {};
    const pn = rec(run.pr_now);
    const url = link(run.pr);
    const stands = rec(run.pr_stands);
    const stale = state === "stale";
    const endedAt = secTime(run.ended);
    const agentDone = phase === "checking" || phase === "ended" || secTime(run.ended) !== null;
    const opened = phase === "ended" && url !== "" && OPENED.has(String(run.outcome));
    return {
        run, state, phase, remote, pn, url, stale, endedAt, agentDone, opened,
        reason: clean(run.state_note) || clean(run.detail),
        observed: secTime(run.updated) ?? at,
        checked: secTime(pn?.checked) ?? at,
        waiting: state === "waiting_ci" || state === "waiting_review",
        standsSince: (name) => (stands?.stage === name ? secTime(stands.since) : null),
        working: state === "queued" || state === "starting" || state === "working",
        overAt: endedAt ?? (stale ? secTime(run.last_activity) : null),
        stoppedWhileChecking: stale && agentDone,
        stopText: agentDone ? "the job stopped reporting while checking" : "the job stopped reporting",
        stoppedAt: stale ? secTime(run.last_activity) : null,
        native: !!(remote.session || remote.session_id || link(remote.url)),
        documentSaved: run.kind !== "fix" && phase === "ended" && state === "complete"
            && run.outcome === "result_saved" && (run.pr === null || run.pr === "" || run.pr === undefined),
        closed: state === "failed" && opened && pn?.state === "CLOSED",
    };
}

function fixObservation(v: RunView): Record<string, unknown> {
    const fixState = v.working ? "running" : v.stale ? "stopped" : v.waiting || v.closed || v.state === "complete" ? "done" : v.state === "failed" ? "failed" : "unknown";
    // The hub records "cannot" when it puts the pull request on hold for the owner; any other failed fix is tried again.
    const cannot = v.run.outcome === "cannot";
    return { run_id: v.run.run_id, over_at: v.overAt, cannot, state: fixState, reason: v.stale ? v.reason || v.stopText : v.reason, since: v.stoppedAt, observed_at: v.observed };
}

function loopRunObservation(v: RunView): Record<string, unknown> {
    const { state, url, run } = v;
    // A stale job whose own session is still open did start: the stalled session is the wait. Any other stale job waits itself.
    const outcome = v.stale ? (v.native && !v.agentDone ? "started" : "stopped")
        : v.working ? "already_running"
        // It opened its pull request, whether or not GitHub said how that stands now.
        : v.waiting || v.closed || (state === "unknown" && v.opened) ? "opened"
        : state === "complete" ? (url ? "opened" : run.outcome === "met_already" || v.documentSaved ? "met_already" : "unknown")
        : state === "failed" ? "failed" : "unknown";
    return { run_id: run.run_id, over_at: v.overAt, outcome, reason: v.stale ? v.reason || v.stopText : v.reason, observed_at: v.observed, since: v.stoppedAt };
}

/**
 * The session's state. An unknown state means the hub cannot tell whether the job is alive: its last phase is then no proof of a
 * running session. A run that ended is over whatever the hub could read about its pull request. The agent's own turn ended well
 * (`agent_done`): what failed is the job after it (its checks, its push), which the start says.
 */
function sessionStateOf(v: RunView): string {
    const { state, phase } = v;
    return v.closed || (state === "failed" && v.run.agent_done === true) ? "ended" : state === "failed" ? "failed" : v.stoppedWhileChecking ? "ended" : state === "stale" ? "stalled"
        : state === "unknown" ? (phase === "ended" ? "ended" : "unknown")
        : v.agentDone ? "ended" : phase === "starting" || phase === "working" ? "running" : "unknown";
}

function sessionObservation(v: RunView): Record<string, unknown> {
    if (v.native) {
        const { remote } = v;
        return {
            session_id: id(remote.session_id) ?? id(remote.session), url: remote.url, state: sessionStateOf(v), last_activity: secTime(v.run.last_activity),
            reason: v.reason, observed_at: v.observed, run_id: v.run.run_id, over_at: v.overAt,
        };
    }
    // Queued jobs and headless or print-mode runs have no session to read: the record's own words say why.
    return { state: "unknown", reason: clean(v.remote.why) || "the run has no agent session to read", observed_at: v.observed, run_id: v.run.run_id };
}

function prObservation(v: RunView): { url: string; state: string } & Record<string, unknown> {
    const { pn, state } = v;
    // A merge counts only when the hub says the run is complete (its commit is seen in the merged pull request).
    const prState = pn?.state === "MERGED" && state !== "complete" ? "unknown"
        : pn?.state === "OPEN" ? "open" : pn?.state === "MERGED" ? "merged" : pn?.state === "CLOSED" ? "closed"
        : v.waiting ? "open" : state === "complete" ? "merged" : "unknown";
    return { url: v.url, state: prState, reason: v.reason, since: prState === "open" ? v.standsSince("review") : null, observed_at: v.checked };
}

function ciObservation(v: RunView): Record<string, unknown> {
    const { pn } = v;
    const ci = pn?.ci === "failing" ? "failed" : pn?.ci === "running" ? "pending" : pn?.ci === "passed" ? "passed"
        // An empty or unknown answer from GitHub never erases the wait the hub's state names.
        : v.state === "waiting_ci" ? "pending" : pn?.ci === "none" ? "none" : "unknown";
    const failing = pn && Array.isArray(pn.failing) ? pn.failing : [];
    return {
        state: ci, failing, reason: ci === "pending" ? v.reason : "", url: v.url,
        since: ci === "pending" ? v.standsSince("ci") ?? v.endedAt : ci === "failed" ? v.standsSince("checks_failed") : null, observed_at: v.checked,
    };
}

function reviewObservation(v: RunView): Record<string, unknown> {
    const { pn } = v;
    const decision = pn && typeof pn.review === "string" ? pn.review : "";
    const fromGitHub = decision === "CHANGES_REQUESTED" || decision === "APPROVED" || decision === "REVIEW_REQUIRED";
    // Once GitHub says merged, a review that was asked for or not passed before it no longer decides anything, also when
    // the hub cannot confirm that this run's commit is in the merge.
    const review = pn?.state === "MERGED" && decision !== "APPROVED" ? "unknown" : decision === "CHANGES_REQUESTED" ? "findings" : decision === "APPROVED" ? "passed"
        : decision === "REVIEW_REQUIRED" ? "pending" : v.state === "waiting_review" ? "pending" : "unknown";
    return {
        state: review, reason: fromGitHub ? REVIEW_TEXT[review] : review === "pending" ? v.reason : "", url: v.url,
        since: review === "pending" ? v.standsSince("review") : null, observed_at: v.checked,
    };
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
        raw = await (deps.exec ?? execFile)(env.PYTHON || "python3", [path, "list", "--json", "--days", String(RUN_RECORDS_WINDOW_DAYS)], RUN_RECORDS_TIMEOUT_MS);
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

type FactsRead = { facts: Facts; decisions: SourceStatus; retries: SourceStatus };
/**
 * What the hub's `task_flow_facts.py` says; each half is unavailable on its own, with the hub's reason. A half that says
 * it was read but holds one row of another shape is unavailable as a whole: a dropped row would hide what waits.
 */
export function parseFacts(got: unknown): FactsRead | undefined {
    const doc = rec(got);
    if (!doc || doc.schema !== FACTS_SCHEMA) return undefined;
    const d = rec(doc.decisions) ?? {}, r = rec(doc.retries) ?? {};
    const isTask = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) <= MAX_TASK;
    const decisions = new Map<number, Decision>(), retries = new Map<number, string>();
    let openRead = Array.isArray(d.open), tasksRead = !!rec(r.tasks);
    for (const row of Array.isArray(d.open) ? d.open : []) {
        const q = rec(row);
        // A question without a task number (one an AI filed) belongs to no task here.
        if (!q || (q.task !== null && !isTask(q.task)) || (q.state !== "open" && q.state !== "answered")) openRead = false;
        else if (q.task !== null) {
            // Of several questions about one task an open one counts, since the owner still has to answer; then the newest.
            const next: Decision = { question: clean(q.question), state: q.state, since: secTime(q.since) };
            const known = decisions.get(q.task as number);
            const newer = !known || (next.since ?? "") >= (known.since ?? "");
            if (!known || (next.state === known.state ? newer : next.state === "open")) decisions.set(q.task as number, next);
        }
    }
    for (const [n, retry] of Object.entries(rec(r.tasks) ?? {})) {
        const at = secTime(rec(retry)?.at);
        if (!/^[1-9]\d*$/.test(n) || !isTask(Number(n)) || !at) tasksRead = false;
        else retries.set(Number(n), at);
    }
    const status = (half: Record<string, unknown>, shaped: boolean): SourceStatus => ({
        available: half.read === true && shaped, observed_at: secTime(half.at),
        reason: half.read === true && !shaped ? "the hub's facts have an unreadable list here"
            : clean(half.note) || (half.read === true ? "" : "the hub's facts do not say this"),
    });
    const said = { decisions: status(d, openRead), retries: status(r, tasksRead) };
    return {
        facts: { decisions: said.decisions.available ? decisions : new Map(), page: link(d.page), retries: said.retries.available ? retries : new Map() },
        ...said,
    };
}

async function readFacts(deps: FlowDeps): Promise<FactsRead> {
    const env = deps.env ?? process.env;
    const path = (env.SOLO_TASK_FLOW_FACTS ?? "").trim();
    const failed = (reason: string): FactsRead => {
        const status = { available: false, observed_at: null, reason };
        return { facts: { decisions: new Map(), page: "", retries: new Map() }, decisions: status, retries: status };
    };
    if (!path) return failed(FACTS_REASON);
    if (!isAbsolute(path) || !(deps.exists ?? existsSync)(path)) return failed("nothing is installed where SOLO_TASK_FLOW_FACTS points");
    try {
        return parseFacts(JSON.parse(await (deps.exec ?? execFile)(env.PYTHON || "python3", [path], RUN_RECORDS_TIMEOUT_MS)))
            ?? failed(`the hub's task flow facts are not ${FACTS_SCHEMA}`);
    } catch {
        return failed("the hub's task flow facts could not be read");
    }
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

/**
 * The hub's run records, read once per call. Each task's run stages come from exactly one source: its newest run
 * record (the run unit). A run record makes its sources readable for its task only (`covered`); a task without a run
 * unit has its run sources read as a whole when the run records were read.
 */
export async function readObservations(deps: FlowDeps = {}): Promise<Observations> {
    const at = (deps.now ?? (() => new Date()))().toISOString();
    const [runs, known] = await Promise.all([readRunRecords(deps, at), readFacts(deps)]);
    const status: SourceStatus = runs?.status ?? {
        available: false, observed_at: null, reason: "the hub's run records are not set up for this server (SOLO_AGENT_RUN_RECORDS)",
    };
    const sources = Object.fromEntries(SOURCES.map((s): [SourceName, SourceStatus] => [s, s === "decisions" || s === "retries" ? known[s]
        : RUN_SOURCES.includes(s) ? status : { available: false, observed_at: null, reason: "the Tasks API gives this per task" }])) as Record<SourceName, SourceStatus>;
    const tasks = new Map<number, Record<string, unknown>>();
    const covered = new Map<number, Partial<Record<SourceName, SourceStatus>>>();
    if (runs?.status.available) {
        for (const [n, unit] of runs.units) {
            tasks.set(n, unit.obs);
            covered.set(n, coverAll(unit.obs, unit.at));
        }
    }
    return { sources, tasks, covered, facts: known.facts };
}

// ---------- the read model ----------

type StageFacts = {
    state: State; blocker?: string; actor?: string; owner?: boolean; last_observed?: string | null; applicable?: boolean;
    since?: string | null; evidence?: Array<[string, unknown]>;
};

function stage(name: StageName, facts: StageFacts): Stage {
    const evidence = (facts.evidence ?? []).map(([label, ref]) => ({ label, ref: link(ref) })).filter((e) => e.ref);
    return {
        stage: name, state: facts.state, applicable: facts.applicable ?? true, source: STAGE_SOURCE[name],
        blocker: clean(facts.blocker), actor: clean(facts.actor, 120), owner_action: facts.owner === true,
        last_observed: facts.last_observed ?? null, waiting_since: facts.since ?? null, evidence,
    };
}

/** One task's stages from its task record (undefined: the Tasks API has no such task or was not read) and its observations. */
export function buildStages(
    task: FlowTask | undefined, obs: Record<string, unknown> | undefined, sources: Record<SourceName, SourceStatus>,
    statusOf: (n: number) => string | undefined = () => undefined, decision?: Decision, page = "",
): Stage[] {
    const c = stageContext(task, obs ?? {}, sources, statusOf, decision, page);
    const ci = ciStage(c), review = reviewStage(c);
    const pr = rec(c.o.pr);
    const prState = pr && typeof pr.state === "string" ? pr.state : "";
    return [
        prerequisitesStage(c), startStage(c), sessionStage(c), pullRequestStage(c), ci, review, fixStage(c), ownerDecisionStage(c),
        // An open pull request waits for merge only when its review is approved and its CI passed, or it has no checks at all
        // (the CI stage then stays unknown: it is not claimed to have passed).
        mergeStage(c, (ci.state === "complete" || rec(c.o.ci)?.state === "none") && review.state === "complete"),
        doneStage(c, prState),
    ];
}

/** What every stage rule reads: the task, its observations and the sources, with the helpers for a stage nothing was observed for. */
type StageContext = {
    task: FlowTask | undefined;
    o: Record<string, unknown>;
    sources: Record<SourceName, SourceStatus>;
    statusOf: (n: number) => string | undefined;
    decision: Decision | undefined;
    page: string;
    savedDocument: Record<string, unknown> | undefined;
    /** Nothing observed for this stage: unknown, with the reason. An absent record is never a proof that nothing started. */
    absent: (name: StageName, applicable?: boolean) => Stage;
    seen: (r: Record<string, unknown>, name: StageName) => string | null;
    notApplicable: (name: StageName, reason: string) => Stage;
};

function stageContext(
    task: FlowTask | undefined, o: Record<string, unknown>, sources: Record<SourceName, SourceStatus>,
    statusOf: (n: number) => string | undefined, decision: Decision | undefined, page: string,
): StageContext {
    const savedDocument = rec(o.document_saved);
    return {
        task, o, sources, statusOf, decision, page, savedDocument,
        absent: (name, applicable = true) => {
            const src = sources[STAGE_SOURCE[name]];
            return stage(name, src.available
                ? { state: "unknown", applicable, blocker: name === "prerequisites" ? "the Tasks API gave no dependency answer for this task" : NO_RUN_REASON }
                : { state: "unknown", applicable, blocker: `no data: ${src.reason}` });
        },
        seen: (r, name) => time(r.observed_at) ?? sources[STAGE_SOURCE[name]].observed_at,
        notApplicable: (name, reason) => stage(name, { state: "skipped", applicable: false, blocker: reason, last_observed: time(savedDocument?.observed_at) }),
    };
}

function prerequisitesStage(c: StageContext): Stage {
    const pre = rec(c.o.prerequisites);
    if (!pre) return c.absent("prerequisites");
    // A missing or malformed list is not "nothing to wait for".
    if (!Array.isArray(pre.waiting_on) || taskNumbers(pre.waiting_on).length !== pre.waiting_on.length) {
        return stage("prerequisites", { state: "unknown", blocker: "the prerequisites source gave no readable waiting_on list", last_observed: c.seen(pre, "prerequisites") });
    }
    const waiting = taskNumbers(pre.waiting_on);
    // The Tasks API lists only so many: when it says there are more, whether the rest is finished is not known.
    const more = pre.more === true ? " of those listed (the Tasks API lists only a part of the prerequisites)" : "";
    return stage("prerequisites", !waiting.length && more
        ? { state: "unknown", blocker: "none of the listed prerequisites is unfinished, but the Tasks API lists only a part of them", last_observed: c.seen(pre, "prerequisites") }
        : waiting.length
        ? {
            state: "waiting", actor: `tasks ${waiting.slice(0, 10).map((n) => `#${n}`).join(", ")}${waiting.length > 10 ? ` and ${waiting.length - 10} more` : ""}`, last_observed: c.seen(pre, "prerequisites"),
            // The blocker text is cut: the count comes first, so none is lost without a word.
            blocker: `waiting on ${waiting.length > 10 || more ? `${waiting.length} tasks${more}: ` : ""}${waiting.slice(0, 10).map((n) => `#${n} (${c.statusOf(n) ?? "status unknown"})`).join(", ")}${waiting.length > 10 ? `, ${waiting.length - 10} more` : ""}`,
        }
        : { state: "complete", last_observed: c.seen(pre, "prerequisites") });
}

function startStage(c: StageContext): Stage {
    const loop = rec(c.o.loop_run);
    if (!loop) return c.absent("start");
    const outcome = typeof loop.outcome === "string" ? loop.outcome : "";
    const reason = clean(loop.reason);
    const common = { last_observed: c.seen(loop, "start") };
    const facts: StageFacts =
        outcome === "opened" || outcome === "met_already" || outcome === "started" ? { ...common, state: "complete" }
        // The run is already going (a queued or live job): the start is running, not done.
        : outcome === "already_running" ? { ...common, state: "running", blocker: reason || "the loop run for this task is already running" }
        : outcome === "failed" ? { ...common, state: "failed", blocker: reason || "the loop run failed", actor: "the agent-tasks loop (next run) or the owner" }
        // The session ended and the job went silent while checking: the agent loop acts, not the owner.
        : outcome === "stopped" ? { ...common, state: "waiting", blocker: reason || "the job stopped reporting", actor: "the agent-tasks loop", since: time(loop.since) }
        : { ...common, state: "unknown", blocker: reason || "the loop run's outcome is not known" };
    return stage("start", facts);
}

function sessionStage(c: StageContext): Stage {
    const session = rec(c.o.session);
    if (c.savedDocument && session?.state === "unknown" && !session.session_id && !session.url) {
        return c.notApplicable("session", "the document was checked and saved without a native session");
    }
    if (!session) return c.absent("session");
    const s = typeof session.state === "string" ? session.state : "";
    const last = time(session.last_activity);
    const common = { last_observed: last ?? c.seen(session, "session"), evidence: [["session", session.url]] as Array<[string, unknown]> };
    const reason = clean(session.reason);
    return stage("session",
        s === "running" ? { ...common, state: "running" }
        : s === "ended" ? { ...common, state: "complete" }
        : s === "failed" ? { ...common, state: "failed", blocker: reason || "the agent session failed", actor: "the agent-tasks loop (next run) or the owner" }
        : s === "stalled" ? {
            ...common, state: "waiting", actor: "the owner or the loop must restart the session", owner: true, since: last,
            blocker: reason || `the agent session is stalled: no activity ${last ? `since ${last}` : "on record"}`,
        }
        : { ...common, state: "unknown", blocker: reason || "the session source reported a state this read model does not know" });
}

function pullRequestStage(c: StageContext): Stage {
    const pr = rec(c.o.pr);
    if (!pr) return c.savedDocument ? c.notApplicable("pull_request", "a checked document result does not require a pull request") : c.absent("pull_request");
    const prState = typeof pr.state === "string" ? pr.state : "";
    const prLink: Array<[string, unknown]> = [["pull request", pr.url]];
    return stage("pull_request",
        prState === "open" || prState === "merged" ? { state: "complete", last_observed: c.seen(pr, "pull_request"), evidence: prLink }
        : prState === "closed" ? { state: "failed", blocker: "the pull request was closed without merging", actor: "the owner", last_observed: c.seen(pr, "pull_request"), evidence: prLink, owner: true }
        : { state: "unknown", blocker: clean(pr.reason) || "the pull request source reported a state this read model does not know", evidence: prLink });
}

function ciStage(c: StageContext): Stage {
    const ci = rec(c.o.ci);
    if (!ci) return c.savedDocument ? c.notApplicable("ci", "a checked document result does not require a pull request") : c.absent("ci");
    const failing = Array.isArray(ci.failing) ? ci.failing.map((f) => clean(f, 80)).filter(Boolean).slice(0, 10) : [];
    const reason = clean(ci.reason);
    const common = { last_observed: c.seen(ci, "ci"), evidence: [["checks", ci.url]] as Array<[string, unknown]> };
    return stage("ci",
        ci.state === "passed" ? { ...common, state: "complete" }
        : ci.state === "pending" ? { ...common, state: "waiting", blocker: reason || "CI checks are still running", actor: "CI", since: time(ci.since) }
        : ci.state === "failed" ? { ...common, state: "failed", blocker: failing.length ? `failing checks: ${failing.join(", ")}` : "CI checks failed", actor: "the fix job or the owner", since: time(ci.since) }
        : ci.state === "none" ? { ...common, state: "unknown", blocker: "no checks are reported on the pull request" }
        : { ...common, state: "unknown", blocker: "the CI source reported a state this read model does not know" });
}

function reviewStage(c: StageContext): Stage {
    const review = rec(c.o.review);
    if (!review) return c.savedDocument ? c.notApplicable("review", "a checked document result does not require a pull request") : c.absent("review");
    const reason = clean(review.reason);
    const common = { last_observed: c.seen(review, "review"), evidence: [["review", review.url]] as Array<[string, unknown]> };
    return stage("review",
        review.state === "passed" ? { ...common, state: "complete" }
        : review.state === "pending" ? { ...common, state: "waiting", blocker: reason || "the review has not run yet", actor: "the reviewer", since: time(review.since) }
        : review.state === "findings" ? { ...common, state: "failed", blocker: reason || "the review found something to fix", actor: "the fix job or the owner" }
        : { ...common, state: "unknown", blocker: "the review source reported a state this read model does not know" });
}

function fixStage(c: StageContext): Stage {
    const fix = rec(c.o.fix);
    if (!fix) return stage("fix", { state: "unknown", applicable: false, blocker: c.sources.fixes.available ? "the newest run of this task is not a fix run" : `no data: ${c.sources.fixes.reason}` });
    const reason = clean(fix.reason);
    const common = { last_observed: c.seen(fix, "fix") };
    return stage("fix",
        fix.state === "done" ? { ...common, state: "complete" }
        : fix.state === "running" ? { ...common, state: "running", blocker: "a fix job is running" }
        // A fix job that stopped reporting waits on the merge job, which starts the fix jobs: it is not running, and the owner does not act yet.
        : fix.state === "stopped" ? { ...common, state: "waiting", blocker: reason || "the job stopped reporting", actor: "the merge job", since: time(fix.since) }
        : fix.state === "failed" && fix.cannot === true ? { ...common, state: "failed", blocker: reason || "the fix job could not fix it", actor: "the owner", owner: true }
        : fix.state === "failed" ? { ...common, state: "failed", blocker: reason || "the fix job failed", actor: "the merge job (it tries again a limited number of times, then tells the owner)" }
        : { ...common, state: "unknown", blocker: "the fix source reported a state this read model does not know" });
}

/** The stage applies only to a task the owner is asked about. An answer the desk has not carried out yet is not the owner's wait. */
function ownerDecisionStage(c: StageContext): Stage {
    const { decision, sources } = c;
    return stage("owner_decision", decision?.state === "open"
        ? { state: "waiting", blocker: `waits for the owner's decision: ${decision.question || "see the decision page"}`, actor: "the owner", owner: true,
            since: decision.since, last_observed: sources.decisions.observed_at, evidence: [["decision page", c.page]] }
        : decision ? { state: "waiting", blocker: "the owner answered; the decision desk carries the answer out at its next run", actor: "the decision desk",
            since: decision.since, last_observed: sources.decisions.observed_at }
        : sources.decisions.available ? { state: "not_started", applicable: false, last_observed: sources.decisions.observed_at }
        : { state: "unknown", applicable: false, blocker: `no data: ${sources.decisions.reason}` });
}

function mergeStage(c: StageContext, approvedAndPassed: boolean): Stage {
    const pr = rec(c.o.pr);
    if (!pr) return c.savedDocument ? c.notApplicable("merge", "a checked document result does not require a pull request") : c.absent("merge");
    const prState = typeof pr.state === "string" ? pr.state : "";
    const prLink: Array<[string, unknown]> = [["pull request", pr.url]];
    return stage("merge",
        prState === "merged" ? { state: "complete", last_observed: c.seen(pr, "merge"), evidence: prLink }
        : prState === "open" ? (approvedAndPassed
            ? { state: "waiting", blocker: clean(pr.reason) || "the pull request is approved and its checks passed; it waits to be merged", actor: "the merge job or the owner", since: time(pr.since), last_observed: c.seen(pr, "merge"), evidence: prLink }
            : { state: "not_started", last_observed: c.seen(pr, "merge"), evidence: prLink })
        : prState === "closed" ? { state: "skipped", blocker: "the pull request was closed without merging", last_observed: c.seen(pr, "merge"), evidence: prLink }
        : { state: "unknown", blocker: clean(pr.reason) || "the pull request source reported a state this read model does not know", evidence: prLink });
}

function doneStage(c: StageContext, prState: string): Stage {
    const { task, sources } = c;
    const tasksSeen = sources.tasks.observed_at;
    return stage("done",
        !task ? (!sources.tasks.available ? { state: "unknown", blocker: `no data: ${sources.tasks.reason}` }
            : { state: "unknown", blocker: "the Tasks API has no task with this number", last_observed: tasksSeen })
        : task.status === "done" ? { state: "complete", last_observed: time(task.updated_at) ?? tasksSeen }
        : task.status === "cancelled" ? { state: "skipped", blocker: "the task was cancelled", last_observed: tasksSeen }
        : task.status === "blocked" ? { state: "waiting", blocker: task.blocked_reasons?.length ? `the task is marked blocked: ${clean(task.blocked_reasons.join("; "))}` : "the task is marked blocked", actor: "the owner", last_observed: tasksSeen, owner: true }
        : prState === "merged" ? { state: "waiting", blocker: "the pull request is merged and the task is not marked done", actor: "the agent-tasks loop or the owner", last_observed: tasksSeen }
        : { state: "not_started", last_observed: tasksSeen });
}

const ACTIVE: readonly State[] = ["failed", "waiting", "running"];

/**
 * One task's flow: the furthest stage that is running, waiting or failed decides it; done only by the task's own status.
 * A failure decides until its own source reports otherwise.
 */
export function buildTaskFlow(
    number: number, task: FlowTask | undefined, obs: Record<string, unknown> | undefined,
    sources: Record<SourceName, SourceStatus>, statusOf?: (n: number) => string | undefined, facts?: Facts,
): TaskFlow & { stages: Stage[] } {
    // A question about a task that is over is only not closed yet.
    const over = task?.status === "done" || task?.status === "cancelled";
    const decision = over ? undefined : facts?.decisions.get(number);
    const stages = buildStages(task, obs, sources, statusOf, decision, facts?.page);
    // The owner answered what a blocked task was asked about: what went wrong before the question is what the answer is for, so
    // it no longer decides, nor asks the owner again. What went wrong after it, or at a time nobody stated, still does; so do an
    // open session that needs the owner, a wait of another kind (its prerequisites) and a job that is running.
    const asked = task?.status === "blocked" && decision?.state === "answered" ? decision.since : null;
    const wentWrong: Record<string, unknown> = {
        start: rec(obs?.loop_run)?.over_at, session: rec(obs?.session)?.over_at, fix: rec(obs?.fix)?.over_at, ci: rec(obs?.ci)?.since,
    };
    const settled = (s: Stage) => {
        const at = time(wentWrong[s.stage]);
        return !!asked && !!at && at <= asked && (s.state === "failed" || (s.state === "waiting" && !s.owner_action && s.stage !== "ci"));
    };
    const applicable = stages.filter((s) => s.applicable && !settled(s));
    const done = stages[stages.length - 1];
    // The first waiting stage decides, unless a failed stage comes before it (a failed stage wins over the waiting ones after
    // it): then the furthest failed stage before it decides. With no waiting stage, the furthest failed stage; with neither,
    // the furthest running stage. A fix job still running is the remedy in progress and decides until it is done.
    const active = (list: Stage[]) => {
        const w = list.findIndex((s) => s.state === "waiting");
        const failed = list.filter((s, i) => s.state === "failed" && (w < 0 || i < w));
        return failed.length ? failed[failed.length - 1] : w >= 0 ? list[w] : [...list].reverse().find((s) => s.state === "running");
    };
    const remedy = applicable.find((s) => s.stage === "fix" && s.state === "running");
    const decide = (list: Stage[]) => remedy ?? active(list);
    // "The task is marked blocked" says nothing about why: an observed blocker of an earlier stage is the cause.
    const furthest = task?.status === "blocked" ? decide(applicable.filter((s) => s !== done)) ?? active([done]) : decide(applicable);
    // Any open stage the owner must act on decides over the stage that decides the flow.
    const ownerOpen = (task?.status === "blocked" ? applicable.filter((s) => s !== done) : applicable).filter((s) => s.owner_action && ACTIVE.includes(s.state));
    const ownerStage = ownerOpen[ownerOpen.length - 1];
    const current = done.state === "complete" ? undefined : done.state === "skipped" ? done
        : ownerStage ?? furthest
            // A pull request the run names, whose state could not be read, says more than a stage nothing was observed for.
            ?? (rec(obs?.pr) ? applicable.find((s) => s.stage === "pull_request" && s.state === "unknown") : undefined)
            // An unknown stage that names a reason beats one that only says "no data" (prerequisites first when all are "no data").
            ?? applicable.find((s) => s.state === "unknown" && !s.blocker.startsWith("no data:")) ?? applicable.find((s) => s.state === "unknown")
            ?? applicable.find((s) => s.state === "not_started");
    // The hub never starts a task marked blocked again: a run of it that failed or went silent is the owner's to take up.
    if (task?.status === "blocked" && current && ["start", "session", "fix"].includes(current.stage) && (current.state === "failed" || current.state === "waiting")) {
        current.owner_action = true;
        current.actor = "the owner";
    }
    const loop = rec(obs?.loop_run), session = rec(obs?.session), pr = rec(obs?.pr), fix = rec(obs?.fix);
    // The queue tries only a task that is todo again, and only one whose run failed or went silent waits for that.
    const retried = task?.status === "todo" && current && ["start", "session"].includes(current.stage) && (current.state === "failed" || current.state === "waiting");
    const observed = stages.map((s) => s.last_observed).filter((t): t is string => !!t).sort();
    return {
        task: number, title: clean(task?.title, 160), task_status: task?.status ?? null,
        state: done.state === "complete" ? "complete" : current?.state ?? "unknown",
        stage: current?.stage ?? null, blocker: current?.blocker ?? "", blocker_source: current?.blocker ? current.source : null,
        actor: current?.actor ?? "", waiting_on_owner: current?.owner_action ?? false,
        waiting_on_owner_decision: over ? false : sources.decisions.available ? decision?.state === "open" : null,
        last_observed: observed[observed.length - 1] ?? null,
        waiting_since: current?.waiting_since ?? null, next_retry: (retried && facts?.retries.get(number)) || null,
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
    run_id: z.string().max(80).optional().describe("Only the task whose chosen run carries this run id"),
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
    // The agent's tasks (any agent:* tag) and every task the run records have a run for.
    const numbers = new Set([...tasks.filter((t) => t.tags.some((tag) => tag.startsWith("agent:"))).map((t) => t.id), ...observations.tasks.keys()]);
    // Dependencies and blocker reasons come from the Tasks API for those numbers, and for the one asked for by number.
    const wanted = [...new Set([...numbers, ...(query.task === undefined ? [] : [query.task])])].sort((a, b) => a - b);
    const answers = await readDependencies(wanted, deps.lookupTasks);
    tasks = tasks.map((t) => {
        const item = answers.get(t.id);
        if (!item?.found) return t;
        // The lookup was read after the list: where it gives the record, its status is the newer one.
        const now = item.task ? { ...t, status: item.task.status, updated_at: item.task.updated_at } : t;
        return item.blocked_reasons.length ? { ...now, blocked_reasons: item.blocked_reasons } : now;
    });
    // A task the lookup found but the list does not hold (the list failed, or it is not listed) takes its record from the lookup.
    const listed = new Set(tasks.map((t) => t.id));
    for (const item of answers.values()) {
        if (item.found && item.task && !listed.has(item.number) && wanted.includes(item.number)) {
            tasks.push({ ...item.task, blocked_reasons: item.blocked_reasons });
            listed.add(item.number);
            // An agent task that only the lookup found is part of the summary's numbers too; asking for another task's number is not.
            if (item.task.tags.some((tag) => tag.startsWith("agent:"))) numbers.add(item.number);
        }
    }
    // Prerequisites are judged per task, from the Tasks API's answer for it: a task the Tasks API does not know, or did not
    // answer for, has no dependency answer, so its prerequisites are unknown.
    const prerequisitesOf = (n: number): SourceStatus => {
        const item = answers.get(n);
        return item?.found ? { available: true, observed_at: now, reason: "" }
            : item ? { available: false, observed_at: null, reason: "the Tasks API has no task with this number" }
            : { available: false, observed_at: null, reason: "the Tasks API did not answer for this task's dependencies" };
    };
    // The source as a whole is available only when the Tasks API answered for every task of the read model.
    const unanswered = [...numbers].filter((n) => !answers.get(n)?.found).length;
    sources.prerequisites = !unanswered ? { available: true, observed_at: now, reason: "" }
        : { available: false, observed_at: answers.size ? now : null, reason: `the Tasks API gave no dependency answer for ${unanswered} of ${numbers.size} tasks` };
    // A task with a run unit reads its run sources from that unit only; a task without one reads them as the run records gave them.
    const sourcesOf = (n: number): Record<SourceName, SourceStatus> => ({ ...sources, ...observations.covered?.get(n), prerequisites: prerequisitesOf(n) });
    /** A task's observations, with the prerequisites the Tasks API gives it. */
    const withDependencies = (n: number, obs: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
        const item = answers.get(n);
        return item?.found ? { ...obs, prerequisites: { waiting_on: item.blocked_by, more: item.more === true, observed_at: now } } : obs;
    };
    const byNumber = new Map(tasks.map((t) => [t.id, t]));
    // A prerequisite that is in no list (archived, or not an agent task of the list) is asked for by number.
    const unknown = [...new Set([...answers.values()].flatMap((item) => item.blocked_by))].filter((n) => !byNumber.has(n) && !answers.has(n));
    const others = await readDependencies(unknown, deps.lookupTasks);
    const statusOf = (n: number) => {
        const item = answers.get(n) ?? others.get(n);
        const status = byNumber.get(n)?.status ?? item?.task?.status;
        return status && item?.archived ? `${status}, archived` : status ?? (item && !item.found ? "no such task" : undefined);
    };
    const flowOf = (n: number) => buildTaskFlow(n, byNumber.get(n), withDependencies(n, observations.tasks.get(n)), sourcesOf(n), statusOf, observations.facts);
    const all = [...numbers].sort((a, b) => b - a).map(flowOf);
    // A task asked for by number that is not one of them is answered, and stays out of the summary.
    const asked = query.task !== undefined && !numbers.has(query.task) ? [flowOf(query.task)] : [];
    const found = [...all, ...asked].filter((f) => (query.task === undefined || f.task === query.task)
        && (!query.state || f.state === query.state) && (!query.stage || f.stage === query.stage)
        && (query.waiting_on_owner === undefined || f.waiting_on_owner === query.waiting_on_owner)
        && (!query.run_id || runIdsOf(observations.tasks.get(f.task) ?? {}).includes(query.run_id)) && (!query.session_id || f.session_id === query.session_id)
        && (!query.pr || f.pr === link(query.pr)));
    const page = found.slice(query.offset, query.offset + query.limit);
    return {
        schema: TASK_FLOW_SCHEMA,
        generated_at: now,
        sources: query.task === undefined ? sources : sourcesOf(query.task),
        // The summary counts every task of the read model, whatever the filters and the page.
        summary: {
            tasks: all.length,
            by_state: Object.fromEntries(STATES.map((s) => [s, all.filter((f) => f.state === s).length])),
            // The list is capped at 100; the total says how many tasks wait on the owner in all.
            waiting_on_owner: all.filter((f) => f.waiting_on_owner).map((f) => f.task).slice(0, 100),
            waiting_on_owner_total: all.filter((f) => f.waiting_on_owner).length,
            // Of the tasks above, those with a question the owner can answer now; null when the decision desk could not be read.
            waiting_on_owner_decision: sources.decisions.available ? all.filter((f) => f.waiting_on_owner_decision).map((f) => f.task).slice(0, 100) : null,
            waiting_on_owner_decision_total: sources.decisions.available ? all.filter((f) => f.waiting_on_owner_decision).length : null,
        },
        matched: found.length,
        offset: query.offset,
        truncated: query.offset + page.length < found.length,
        tasks: page.map(({ stages, ...row }): TaskFlow => (query.task !== undefined ? { ...row, stages } : row)),
    };
}
