/**
 * Start one of the owner's agent tasks now, by its number (task #678).
 *
 * This server never decides whether a task may run. It checks the request (a task number, a host,
 * dry_run, a request id) and hands exactly those to the hub's targeted runner
 * (`infra/scripts/agent/agent_task_now.py`), named by SOLO_AGENT_TASK_RUNNER: this repository does
 * not know where the hub is. The runner keeps every rule of the scheduled loop (queue, dependencies,
 * daily and per-task limits, pauses, one run at a time, the pull request lifecycle) and answers one
 * JSON line; that answer is passed on. `status` asks the runner's read-only `--status` what it has on record
 * for a request id: that is how a lost answer is asked about, because it can never start a run. When the runner is not set, missing, silent, or answers about
 * another task, the result is `unavailable` and nothing else is tried: no scheduled loop is started
 * in its place, because a loop takes the next task in the queue, not this one.
 */
import { execFile as nodeExecFile } from "child_process";
import { existsSync } from "fs";
import { isAbsolute } from "path";
import { z } from "zod";

// Phase 1 of the hub runner: a task is started by number on the Mac only (WSL stays the scheduled job's backup).
export const TASK_HOSTS = ["auto", "mac"] as const;
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const MAX_TASK = 999_999_999;

export const runTaskNowSchema = {
    task: z.number().int().min(1).max(MAX_TASK).describe("The task number (the task must be todo and tagged agent:claude)"),
    host: z.enum(TASK_HOSTS).default("auto").describe("Where to run it: auto or mac (only the Mac starts a task by number)"),
    dry_run: z.boolean().default(false).describe("true: only say whether it would start"),
    request_id: z.string().regex(REQUEST_ID).optional()
        .describe("Your own id for this request; the same id again returns the first run and starts nothing"),
    status: z.boolean().default(false)
        .describe("true: only read what is on record for request_id (needs one); never starts anything"),
};
/** Strict: an unknown field (dryRun for dry_run) is refused, never dropped, so a misspelt dry run cannot start a task. */
export const runTaskNowInputSchema = z.object(runTaskNowSchema).strict();
const inputSchema = runTaskNowInputSchema;
export type RunTaskNowInput = z.input<typeof inputSchema>;

/** What the hub runner may answer; anything else is not passed on. */
export const OUTCOMES = [
    "eligible", "started", "opened", "failed", "already_running", "already_completed", "waiting_prerequisites",
    "waiting_pr", "quota_exhausted", "host_unavailable", "runner_paused", "invalid_task", "invalid_request", "blocked",
    "unknown_request",
] as const;
/** Outcomes that mean a real run exists: never a truthful answer to a dry run. */
const REAL_RUN: readonly string[] = ["started", "opened", "failed"];
export type Outcome = (typeof OUTCOMES)[number] | "unavailable";

export type RunTaskNowResult = {
    task: number;
    outcome: Outcome;
    blocker: string;
    requested_host: string;
    host: string | null;
    request_id: string;
    run: Record<string, unknown>;
    next_action: string;
    dry_run: boolean;
    duplicate?: boolean;
    waiting_on?: number[];
};

export type RunTaskDeps = {
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    /** Runs the command with separate arguments (never a shell) and gives its stdout, or throws. */
    exec?: (file: string, args: string[], timeoutMs: number) => Promise<string>;
    /** How long to wait for the runner's answer (default RUN_TIMEOUT_MS); a read-only caller waits less. */
    timeoutMs?: number;
};

export const RUN_TIMEOUT_MS = 240_000;

function execFile(file: string, args: string[], timeoutMs: number): Promise<string> {
    return new Promise((done, fail) => {
        nodeExecFile(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
            if (error) fail(error);
            else done(stdout);
        });
    });
}

function unavailable(input: { task: number; host: string; dry_run: boolean; request_id?: string }, why: string): RunTaskNowResult {
    return {
        task: input.task, outcome: "unavailable", blocker: why, requested_host: input.host, host: null,
        request_id: input.request_id ?? "", run: {}, dry_run: input.dry_run,
        next_action: "nothing was started; set SOLO_AGENT_TASK_RUNNER to the hub's agent_task_now.py (main copy) and ask again",
    };
}

/**
 * The runner was called and its answer was lost (a timeout, a crash, an unreadable reply). It may already have
 * launched its detached worker, so this never says that nothing was started and never suggests a blind retry.
 */
function unknownState(input: { task: number; host: string; dry_run: boolean; request_id?: string }, why: string): RunTaskNowResult {
    return {
        ...unavailable(input, `${why}; it is not known whether a run was started`),
        // The id may not have been recorded before the runner failed, so the same request again could start a
        // run: only the read-only status question is safe.
        next_action: input.request_id
            ? `do not send this request again: ask with status true and the same request_id (${input.request_id}), which `
                + "only reads what is on record and starts nothing (unknown_request means no run was recorded for it)"
            : "do not send this request again, not even as a dry run: look at the task's own state first (its status, "
                + `its branch agents/task-t${input.task} and pull request, the hub's agent-tasks log), and send a `
                + "request_id with the next request so a lost answer can be asked about",
    };
}

const text = (value: unknown, limit = 600): string => (typeof value === "string" ? value.slice(0, limit) : "");

/** The runner's last JSON line as a result, or undefined when it is not an answer about this task. */
export function readAnswer(stdout: string, task: number): RunTaskNowResult | undefined {
    const line = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
    if (!line) return undefined;
    let got: unknown;
    try {
        got = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (typeof got !== "object" || got === null || Array.isArray(got)) return undefined;
    const a = got as Record<string, unknown>;
    if (a.task !== task || !(OUTCOMES as readonly string[]).includes(a.outcome as string)) return undefined;
    const run = typeof a.run === "object" && a.run !== null && !Array.isArray(a.run) ? (a.run as Record<string, unknown>) : {};
    // All of the list or none of it: a list with a value that is not a task number is not passed on in part
    // (the blocker text still says what is waited for).
    const waiting = Array.isArray(a.waiting_on) && a.waiting_on.every((n) => Number.isInteger(n)) ? (a.waiting_on as number[]) : [];
    return {
        task,
        outcome: a.outcome as Outcome,
        blocker: text(a.blocker),
        requested_host: text(a.requested_host, 8),
        host: text(a.host, 8) || null,
        request_id: text(a.request_id, 64),
        run: Object.fromEntries(["branch", "repo", "pr", "log", "session"]
            .filter((k) => typeof run[k] === "string").map((k) => [k, text(run[k], 300)])),
        next_action: text(a.next_action),
        dry_run: a.dry_run === true,
        ...(a.duplicate === true ? { duplicate: true } : {}),
        ...(waiting.length ? { waiting_on: waiting } : {}),
    };
}

/** Thrown for input the tool refuses before anything runs. */
export class RunTaskInputError extends Error {}

export async function runTaskNow(raw: unknown, deps: RunTaskDeps = {}): Promise<RunTaskNowResult> {
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) {
        throw new RunTaskInputError("task must be a task number, host auto or mac, dry_run true or false, "
            + "request_id 1-64 letters, digits, dot, dash or underscore");
    }
    const input = parsed.data;
    if (input.status && (!input.request_id || input.dry_run)) {
        throw new RunTaskInputError("status true needs a request_id and no dry_run: it only reads what is on record for that id");
    }
    const env = deps.env ?? process.env;
    const runner = (env.SOLO_AGENT_TASK_RUNNER ?? "").trim();
    if (!runner) return unavailable(input, "the hub's targeted task runner is not set up for this server (SOLO_AGENT_TASK_RUNNER)");
    if (!isAbsolute(runner) || !(deps.exists ?? existsSync)(runner)) {
        return unavailable(input, "the hub's targeted task runner is not installed where SOLO_AGENT_TASK_RUNNER points");
    }
    const args = [runner, String(input.task), "--host", input.host];
    if (input.request_id) args.push("--request-id", input.request_id);
    if (input.status) args.push("--status");
    else if (input.dry_run) args.push("--dry-run");
    // A status question only reads: when its answer is lost, nothing was started by it and it may be asked again.
    const lost = (why: string): RunTaskNowResult => (input.status
        ? { ...unavailable(input, why), next_action: "this status question started nothing; ask it again" }
        : unknownState(input, why));
    let stdout: string;
    try {
        stdout = await (deps.exec ?? execFile)(env.PYTHON || "python3", args, deps.timeoutMs ?? RUN_TIMEOUT_MS);
    } catch {
        return lost("the hub's targeted task runner did not answer");
    }
    const answer = readAnswer(stdout, input.task);
    if (!answer) return lost("the hub's targeted task runner gave no answer about this task");
    // A dry run that came back as a real run would mean the runner ignored the flag: never report it as fine,
    // whatever dry_run the answer echoes.
    if (input.dry_run && (!answer.dry_run || REAL_RUN.includes(answer.outcome))) {
        return unknownState(input, "the runner did not confirm the dry run");
    }
    // A status answer is about one request id: an answer for another id, or none, is not this request's state.
    if (input.status && answer.request_id !== input.request_id) {
        return lost("the hub's targeted task runner answered about another request id");
    }
    if (!input.status && answer.outcome === "unknown_request") {
        return unknownState(input, "the runner answered a status question that was not asked");
    }
    return answer;
}
