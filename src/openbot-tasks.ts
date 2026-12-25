/**
 * Read-only view of the OpenBot tasks that the owner's own OpenBot connection sent (task #723).
 *
 * It reads OpenBot's own MCP tools (`list_tasks`, `get_task_result`, `get_usage`; OpenBot 0.94) through the hub's
 * existing bridge, a stdio MCP program named by SOLO_OPENBOT_BRIDGE. The bridge holds the key; this server never sees
 * it, passes none of its own environment on, and can call no other tool. OpenBot decides what the connection may see.
 *
 * Nothing is guessed: what OpenBot does not give (heartbeat, error text, finish time, events) is null and named in
 * `unknown`. Contract and gaps: docs/OPENBOT-TASKS.md.
 */
import { existsSync } from "fs";
import { isAbsolute } from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { clean } from "./task-flow.js";
import { MAX_TASK } from "./task-run.js";

export const OPENBOT_TASKS_SCHEMA = "solo-empire.openbot-tasks.v1";
/** The only OpenBot tools this server calls, as the bridge names them. */
type ReadTool = "openbot.list_tasks" | "openbot.get_task_result" | "openbot.get_usage";

/** OpenBot's own delivery states, `waiting_for_person`, and `unknown` for anything else. */
export const OPENBOT_STATES = ["queued", "starting", "running", "waiting_for_person", "completed", "failed", "interrupted", "cancelled", "unknown"] as const;
export type OpenBotState = (typeof OPENBOT_STATES)[number];
const ACTIVE: readonly OpenBotState[] = ["queued", "starting", "running", "waiting_for_person"];

const RECEIPT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Time for what the answer is about (connect and its first read), then for what only adds to it. Together they stay under the 60 s after which an MCP client usually gives up. */
const MAIN_MS = 30_000;
const EXTRA_MS = 15_000;
const UPSTREAM_PAGE = 100;
/** How far back one receipt is looked for in the list (its send time and agent are only there). */
const MAX_SCAN = 1000;

export const openBotTasksInputSchema = z.object({
    receipt: z.string().regex(RECEIPT).optional().describe("One task message's receipt: the answer adds its answer text and output files"),
    query: z.string().min(1).max(256).optional().describe("Only messages whose text contains this, for example #677"),
    overdue_after_minutes: z.number().int().min(1).max(10_080).default(60).describe("An active task older than this is marked overdue"),
    limit: z.number().int().min(1).max(50).default(25),
    offset: z.number().int().min(0).max(100_000).default(0),
}).strict().refine((q) => q.receipt === undefined || (q.query === undefined && q.offset === 0), "receipt goes without query and offset");

export type OpenBotDeps = {
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    now?: () => number;
    /** Opens the connection to the bridge (tests give an in-memory one). */
    connect?: (bridge: string) => Transport;
    mainMs?: number;
    extraMs?: number;
};

type SourceCode = "ok" | "not_configured" | "unavailable" | "access_denied" | "not_found" | "bad_answer";
const REASONS: Record<Exclude<SourceCode, "ok">, string> = {
    not_configured: "SOLO_OPENBOT_BRIDGE does not name an installed OpenBot bridge (an absolute path)",
    unavailable: "OpenBot or its bridge did not answer",
    access_denied: "OpenBot refused this connection (its key was revoked, has expired or may not read tasks)",
    not_found: "OpenBot has no such receipt for this connection: it was never sent by it, was removed, or its agent is no longer shared",
    bad_answer: "OpenBot's answer did not have the expected shape",
};
class ReadError extends Error {
    constructor(readonly code: Exclude<SourceCode, "ok">) { super(code); }
}

const rec = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});
const ident = (value: unknown): string | null => (typeof value === "string" && RECEIPT.test(value) ? value : null);
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

/**
 * A labelled value: the label (quoted or in Markdown marks), `=` or `:`, then a quoted value, or else everything to the end
 * of that line (where an unquoted value ends cannot be known), or a whole block. The value may start on the next line. An
 * escaped quote does not end a quoted value, and without its closing quote the rest of the text goes: too much rather than
 * too little.
 */
const LABEL = /(?:token|secret|pass[ _-]?(?:word|wd|phrase|code)|(?:api|access|auth|private|signing|encryption)[ _-]?key|credential|authorization|รหัสผ่าน)s?(?: ?\([^()\r\n]{0,40}\))?[\\"'`*_~]*\s*[=:]\s*/;
/** A code block (``` or ~~~) up to a line that starts with the same fence, at least as long, or to the end of the text. */
const FENCED = /(?:[*_>`\s]|~~(?!~))*?(?<fence>`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?(?:(?<=\n[ \t>]*)\k<fence>[`~]*|$)/;
/** A YAML block (`|` or `>`) with its indented lines. */
const YAML_BLOCK = /[`*_~\s]*[|>][+\-\d]{0,3}[ \t]*(?:\r?\n(?:[ \t]+[^\r\n]*|(?=\r?\n)))+/;
const QUOTED_OR_LINE = /[`*_~>|\s]*(?:\\*"(?:\\[\s\S]?|[^"\\])*(?:"|$)|\\*'(?:\\[\s\S]?|[^'\\])*(?:'|$)|[^\r\n]+)/;
const LABELLED = new RegExp(`(${LABEL.source})(?:${FENCED.source}|${YAML_BLOCK.source}|${QUOTED_OR_LINE.source})`, "gi");

/** Bounded text without keys. OpenBot redacts its own text first; this is the second pass. */
export function cleanText(value: unknown, limit: number): string {
    if (typeof value !== "string") return "";
    return clean(value
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
        .replace(/:\/\/[^\s/]+@/g, "://[redacted]@")
        .replace(LABELLED, "$1[redacted]"), limit);
}

/** Empire task numbers the message itself names ("task #677"). A mention, not proof that the work belongs to it. */
export function mentionedTasks(text: unknown): number[] {
    if (typeof text !== "string") return [];
    const found = [...text.matchAll(/(?:\btasks?|งาน)\s*#(\d{1,9})(?!\d)/gi)].map((m) => Number(m[1]));
    return [...new Set(found)].filter((n) => n >= 1 && n <= MAX_TASK).slice(0, 20);
}

/** Facts no OpenBot 0.94 read tool gives for a task. */
const NEVER_GIVEN = ["heartbeat", "finished_at"] as const;
const BLOCKER: Partial<Record<OpenBotState, string>> = {
    waiting_for_person: "the agent waits for a person's answer in OpenBot",
};

function toRow(raw: Record<string, unknown>, now: number, overdueMinutes: number) {
    const state = (OPENBOT_STATES as readonly unknown[]).includes(raw.state) ? raw.state as OpenBotState : "unknown";
    const sent = typeof raw.createdAt === "string" && raw.createdAt.length <= 40 ? Date.parse(raw.createdAt) : NaN;
    const known = Number.isFinite(sent) && sent <= now + 60_000;
    const active = ACTIVE.includes(state);
    // Only a task that has not ended is still ageing; OpenBot does not say when an ended one ended.
    const elapsed = known && active ? Math.max(0, Math.round((now - sent) / 1000)) : null;
    const unknown: string[] = [...NEVER_GIVEN];
    if (state === "unknown") unknown.push("state");
    if (ident(raw.agentId) === null) unknown.push("agent_id");
    if (typeof raw.text !== "string") unknown.push("text", "mentioned_tasks");
    if (!known) unknown.push("created_at");
    if (elapsed === null) unknown.push("elapsed_seconds");
    if (state === "failed" || state === "interrupted" || state === "unknown") unknown.push("error");
    if (state === "unknown") unknown.push("blocker");
    const overdue = active && elapsed !== null ? elapsed > overdueMinutes * 60 : null;
    if (active && overdue === null) unknown.push("overdue");
    return {
        receipt: ident(raw.receipt),
        agent_id: ident(raw.agentId),
        state,
        created_at: known ? new Date(sent).toISOString() : null,
        elapsed_seconds: elapsed,
        overdue,
        last_observed: new Date(now).toISOString(),
        heartbeat: null,
        finished_at: null,
        error: null,
        blocker: BLOCKER[state] ?? null,
        mentioned_tasks: mentionedTasks(raw.text),
        text: cleanText(raw.text, 200) || null,
        unknown,
    };
}

function openBridge(bridge: string, env: NodeJS.ProcessEnv): Transport {
    const [command, args] = bridge.endsWith(".py") ? [env.PYTHON || "python3", [bridge]] : [bridge, []];
    // No `env`: the SDK passes HOME, PATH and the like only, so this server's own tokens stay here. No shell.
    return new StdioClientTransport({ command, args, stderr: "ignore" });
}

/** A moment on a clock that never jumps, and the milliseconds left until it. */
const within = (ms: number): number => performance.now() + ms;
const left = (until: number): number => Math.max(1, Math.ceil(until - performance.now()));

/** True when the server says it has no such tool: OpenBot leaves out the tools that the key's permissions do not cover. */
function toolMissing(name: ReadTool, said: unknown): boolean {
    const own = name.slice("openbot.".length);
    return typeof said === "string" && ["not found", "disabled"].some((end) => said.endsWith(`Tool ${own} ${end}`) || said.endsWith(`Tool ${name} ${end}`));
}

async function call(client: Client, name: ReadTool, args: Record<string, unknown>, until: number): Promise<Record<string, unknown>> {
    let got: Record<string, unknown>;
    try {
        got = rec(await client.callTool({ name, arguments: args }, undefined, { timeout: left(until) }));
    } catch (error) {
        // The bridge reports OpenBot's HTTP status in its message; the message itself is not passed on.
        const message = String((error as Error)?.message);
        const refused = /\bHTTP 40[13]\b/.test(message) || toolMissing(name, message)
            || (error instanceof McpError && error.code === ErrorCode.MethodNotFound); // no tools at all
        throw new ReadError(refused ? "access_denied" : "unavailable");
    }
    if (got.isError === true) {
        const said = Array.isArray(got.content) ? rec(got.content[0]).text : undefined;
        throw new ReadError(said === "access_denied" || toolMissing(name, said) ? "access_denied" : said === "not_found" ? "not_found" : "unavailable");
    }
    return rec(got.structuredContent);
}

async function listPage(client: Client, args: { offset: number; limit: number; query?: string }, until: number): Promise<Record<string, unknown>[]> {
    const { tasks } = await call(client, "openbot.list_tasks", args, until);
    if (!Array.isArray(tasks)) throw new ReadError("bad_answer");
    const rows = tasks.map(rec);
    // One item that is not a task makes the whole answer doubtful: a count or an empty row would be made up.
    if (rows.some((r) => ident(r.receipt) === null || typeof r.state !== "string")) throw new ReadError("bad_answer");
    return rows.slice(0, args.limit);
}

/** The list row of one receipt, or undefined when it is not among the newest MAX_SCAN or the list cannot be read in time. */
async function findRow(client: Client, receipt: string, until: number): Promise<Record<string, unknown> | undefined> {
    try {
        for (let offset = 0; offset < MAX_SCAN && performance.now() < until; offset += UPSTREAM_PAGE) {
            const page = await listPage(client, { offset, limit: UPSTREAM_PAGE }, until);
            const row = page.find((r) => r.receipt === receipt);
            if (row || page.length < UPSTREAM_PAGE) return row;
        }
    } catch (error) {
        if (!(error instanceof ReadError)) throw error;
    }
    return undefined;
}

async function readUsage(client: Client, until: number) {
    try {
        const u = await call(client, "openbot.get_usage", {}, until);
        return {
            active: count(u.active), sent_last_hour: count(u.used), max_per_hour: count(u.runsPerHour),
            // OpenBot says `unknown` when the cost of a run is missing: its sum is then too low to show.
            cost_usd: u.unknown === false ? count(u.costUsd) : null,
        };
    } catch (error) {
        if (!(error instanceof ReadError)) throw error;
        return null;
    }
}

export async function getOpenBotTasks(raw: unknown, deps: OpenBotDeps = {}) {
    const query = openBotTasksInputSchema.parse(raw ?? {});
    const env = deps.env ?? process.env;
    const clock = deps.now ?? Date.now;
    const answer = (code: SourceCode, more: Record<string, unknown> = {}) => ({
        schema: OPENBOT_TASKS_SCHEMA,
        generated_at: new Date(clock()).toISOString(),
        source: { available: code === "ok" || code === "not_found", code, reason: code === "ok" ? "" : REASONS[code] },
        usage: null as Awaited<ReturnType<typeof readUsage>>,
        offset: query.offset,
        // null: not known, because the list was not read.
        truncated: null as boolean | null,
        tasks: [] as Record<string, unknown>[],
        ...more,
    });
    const bridge = (env.SOLO_OPENBOT_BRIDGE ?? "").trim();
    if (!isAbsolute(bridge) || !(deps.exists ?? existsSync)(bridge)) return answer("not_configured");
    const client = new Client({ name: "solo-empire-openbot-read", version: "1.0.0" });
    const main = within(deps.mainMs ?? MAIN_MS);
    const extra = () => within(deps.extraMs ?? EXTRA_MS);
    try {
        try {
            await client.connect(deps.connect?.(bridge) ?? openBridge(bridge, env), { timeout: left(main) });
        } catch (error) {
            throw new ReadError(/\bHTTP 40[13]\b/.test(String((error as Error)?.message)) ? "access_denied" : "unavailable");
        }
        if (query.receipt !== undefined) {
            const result = await call(client, "openbot.get_task_result", { receipt: query.receipt }, main);
            if (result.receipt !== query.receipt || typeof result.state !== "string") throw new ReadError("bad_answer");
            const observed = clock();
            const row = await findRow(client, query.receipt, extra());
            const files = Array.isArray(result.files) ? result.files.map(rec) : [];
            const task = {
                ...toRow({ ...row, receipt: query.receipt, state: result.state }, observed, query.overdue_after_minutes),
                evidence: {
                    answer: cleanText(result.answer, 2000) || null,
                    answer_truncated: typeof result.answer === "string" && result.answer.length > 2000,
                    files: files.slice(0, 20).map((f) => ({ name: cleanText(f.name, 120), mime_type: cleanText(f.mimeType, 80), size: count(f.size) })),
                    files_total: files.length,
                },
            };
            if (task.state === "completed" && task.evidence.answer === null) task.unknown.push("answer");
            return answer("ok", { truncated: false, tasks: [task] });
        }
        const rows = await listPage(client, { offset: query.offset, limit: query.limit + 1, ...(query.query ? { query: query.query } : {}) }, main);
        // Now, not after the next call: a slow get_usage must not age the rows.
        const observed = clock();
        const usage = await readUsage(client, extra());
        return answer("ok", {
            usage,
            truncated: rows.length > query.limit,
            tasks: rows.slice(0, query.limit).map((r) => toRow(r, observed, query.overdue_after_minutes)),
        });
    } catch (error) {
        if (error instanceof ReadError) return answer(error.code);
        throw error;
    } finally {
        await client.close().catch(() => undefined);
    }
}
