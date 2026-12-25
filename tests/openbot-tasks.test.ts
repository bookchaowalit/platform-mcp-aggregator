import "./empty-ops-root.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { cleanText, getOpenBotTasks, mentionedTasks, type OpenBotDeps } from "../src/openbot-tasks.js";
import { registerOpenBotTaskTools } from "../src/tools/openbot-tasks.js";

// A made-up OpenBot with the 0.94 answers: a connection sees the messages it sent itself, and no others.
const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
type Row = { receipt: string; sender: string; agentId: string; state: string; createdAt: string; text: string; answer?: string; files?: unknown[] };
const row = (receipt: string, state: string, minutes: number, more: Partial<Row> = {}): Row =>
    ({ receipt, sender: "mine", agentId: "agent-a", state, createdAt: ago(minutes), text: `do ${receipt}`, ...more });

type Fake = { slowList?: number; rows?: Row[]; deny?: boolean; fail?: string; only?: string; override?: Record<string, Record<string, unknown>> };
function openBot({ slowList = 0, rows = [], deny, fail, only, override }: Fake) {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const connect = () => {
        const [near, far] = InMemoryTransport.createLinkedPair();
        const server = new Server({ name: "openbot", version: "1.1.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
            const args = params.arguments ?? {};
            calls.push({ name: params.name, args });
            const refuse = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
            const give = (value: Record<string, unknown>) => ({ content: [], structuredContent: value });
            if (deny) return refuse("access_denied");
            if (fail && (!only || only === params.name)) throw new Error(fail);
            if (override?.[params.name]) return give(override[params.name]);
            const owned = rows.filter((r) => r.sender === "mine");
            if (params.name === "openbot.list_tasks") {
                if (slowList) await new Promise((done) => setTimeout(done, slowList));
                const { offset, limit } = args as { offset: number; limit: number };
                return give({ tasks: owned.slice(offset, offset + limit)
                    .map(({ receipt, agentId, state, createdAt, text }) => ({ receipt, taskRef: receipt, agentId, state, createdAt, text })) });
            }
            if (params.name === "openbot.get_usage") return give({ used: 2, active: 1, costUsd: 0.5, unknown: false, runsPerHour: 30 });
            const mine = owned.find((r) => r.receipt === args.receipt);
            return mine ? give({ receipt: mine.receipt, state: mine.state, answer: mine.answer ?? null, files: mine.files ?? [] }) : refuse("not_found");
        });
        void server.connect(far);
        return near;
    };
    const deps: OpenBotDeps = { env: { SOLO_OPENBOT_BRIDGE: "/bridge.py" }, exists: () => true, now: () => NOW, connect };
    return { calls, deps };
}
const read = async (fake: Fake, query: Record<string, unknown> = {}) => {
    const { deps, calls } = openBot(fake);
    const got = await getOpenBotTasks(query, deps) as any;
    return { got, calls };
};

test("every state of OpenBot is passed on with what is known, and the rest is named unknown", async () => {
    const states = ["queued", "starting", "running", "waiting_for_person", "completed", "failed", "interrupted", "cancelled"];
    const { got } = await read({ rows: states.map((s) => row(s, s, 10)) });
    assert.deepEqual(got.tasks.map((t: { state: string }) => t.state), states);
    const by = Object.fromEntries(got.tasks.map((t: { state: string }) => [t.state, t]));
    for (const t of got.tasks) {
        assert.equal(t.heartbeat, null);
        assert.ok(t.unknown.includes("heartbeat") && t.unknown.includes("finished_at"));
        assert.equal(t.last_observed, new Date(NOW).toISOString());
    }
    for (const s of states.slice(0, 4)) assert.deepEqual([by[s].elapsed_seconds, by[s].overdue], [600, false], s);
    // Ended: OpenBot does not say when, so no elapsed time is made up.
    for (const s of states.slice(4)) {
        assert.deepEqual([by[s].elapsed_seconds, by[s].overdue], [null, null], s);
        assert.ok(by[s].unknown.includes("elapsed_seconds"), s);
    }
    assert.match(by.waiting_for_person.blocker, /person/);
    assert.ok(by.failed.unknown.includes("error"));
    assert.ok(!by.completed.unknown.includes("error"));
});

test("stuck or stale: an old active task is overdue, a cancelled or completed one never is", async () => {
    const rows = [row("stuck", "running", 90), row("stale", "queued", 61), row("fresh", "running", 60), row("gone", "cancelled", 900), row("done", "completed", 900)];
    const { got } = await read({ rows });
    assert.deepEqual(got.tasks.map((t: { overdue: boolean | null }) => t.overdue), [true, true, false, null, null]);
    const later = await read({ rows }, { overdue_after_minutes: 120 });
    assert.equal(later.got.tasks[0].overdue, false);
});

test("a state or time that is not understood is unknown, never healthy", async () => {
    const { got } = await read({ rows: [row("a", "paused", 5), row("b", "running", 5, { createdAt: "soon" }), row("c", "running", -600)] });
    assert.equal(got.tasks[0].state, "unknown");
    assert.ok(["state", "error", "blocker"].every((f) => got.tasks[0].unknown.includes(f)));
    for (const t of got.tasks.slice(1)) {
        assert.deepEqual([t.created_at, t.elapsed_seconds, t.overdue], [null, null, null]);
        assert.ok(["created_at", "elapsed_seconds", "overdue"].every((f) => t.unknown.includes(f)));
    }
});

test("one receipt: state, answer, files and its send time from further down the list", async () => {
    const rows = [...Array.from({ length: 130 }, (_, n) => row(`filler-${n}`, "completed", 1)),
        row("wanted", "completed", 30, { text: "task #677 status", answer: "all good", files: [{ id: "f", name: "a.txt", mimeType: "text/plain", size: 3 }] })];
    const { got, calls } = await read({ rows }, { receipt: "wanted" });
    const [t] = got.tasks;
    assert.deepEqual([t.receipt, t.state, t.agent_id, t.created_at, t.mentioned_tasks], ["wanted", "completed", "agent-a", ago(30), [677]]);
    assert.deepEqual(t.evidence, { answer: "all good", answer_truncated: false, files: [{ name: "a.txt", mime_type: "text/plain", size: 3 }], files_total: 1 });
    assert.deepEqual(calls.map((c) => c.args.offset), [undefined, 0, 100]);
});

test("one receipt whose list row cannot be read still gives its state, the rest unknown", async () => {
    const { got } = await read({ rows: [row("r", "running", 5)], fail: "down", only: "openbot.list_tasks" }, { receipt: "r" });
    assert.equal(got.tasks[0].state, "running");
    assert.ok(["agent_id", "created_at", "text", "mentioned_tasks"].every((f) => got.tasks[0].unknown.includes(f)));
});

test("a slow list does not hold back one receipt: its state comes in time and the search stops", async () => {
    const rows = [...Array.from({ length: 900 }, (_, n) => row(`filler-${n}`, "completed", 1)), row("r", "running", 5)];
    const { deps, calls } = openBot({ rows, slowList: 40 });
    const started = performance.now();
    const got = await getOpenBotTasks({ receipt: "r" }, { ...deps, extraMs: 100 }) as any;
    assert.ok(performance.now() - started < 300);
    assert.equal(got.tasks[0].state, "running");
    assert.ok(got.tasks[0].unknown.includes("created_at"));
    const asked = calls.length;
    await new Promise((done) => setTimeout(done, 150));
    assert.ok(asked <= 4 && calls.length === asked);
    // The list itself is the answer when no receipt is asked for: too slow is unavailable, not empty.
    const list = await getOpenBotTasks({}, { ...deps, mainMs: 20 });
    assert.equal(list.source.code, "unavailable");
});

test("another connection's task is neither listed nor readable, and nothing about it leaks", async () => {
    const rows = [row("mine-1", "running", 1), row("theirs", "completed", 1, { sender: "other", text: "private words", answer: "private answer" })];
    const list = await read({ rows });
    assert.deepEqual(list.got.tasks.map((t: { receipt: string }) => t.receipt), ["mine-1"]);
    const one = await read({ rows }, { receipt: "theirs" });
    const never = await read({ rows }, { receipt: "never-sent" });
    assert.equal(one.got.source.code, "not_found");
    assert.deepEqual(one.got, never.got);
    assert.doesNotMatch(JSON.stringify([list.got, one.got]), /private/);
});

test("access denied, by OpenBot's answer or its HTTP status", async () => {
    for (const fake of [{ deny: true }, { fail: "OpenBot: HTTP 401" }, { fail: "OpenBot: HTTP 403" }]) {
        const { got } = await read({ rows: [row("a", "running", 1)], ...fake });
        assert.deepEqual([got.source.available, got.source.code, got.tasks, got.truncated], [false, "access_denied", [], null]);
    }
});

test("a key without the tasks permission: the tool is missing while the connection works, so access is denied", async () => {
    const base = openBot({}).deps;
    const ask = async (server: McpServer | Server, query = {}) => {
        const connect = () => {
            const [near, far] = InMemoryTransport.createLinkedPair();
            void server.connect(far);
            return near;
        };
        return (await getOpenBotTasks(query, { ...base, connect })).source.code;
    };
    // The real server library, with only a tool of another permission.
    for (const query of [{}, { receipt: "a" }]) {
        const server = new McpServer({ name: "openbot", version: "1.1.0" });
        server.registerTool("openbot.list_workflows", {}, async () => ({ content: [] }));
        assert.equal(await ask(server, query), "access_denied");
    }
    // No tools at all: the method itself is missing.
    assert.equal(await ask(new McpServer({ name: "openbot", version: "1.1.0" })), "access_denied");
    // As the bridge gives it: OpenBot's own tool name, in a result or as an error.
    for (const answer of [
        async () => ({ isError: true, content: [{ type: "text" as const, text: "MCP error -32602: Tool list_tasks not found" }] }),
        async () => { throw new McpError(ErrorCode.InvalidParams, "Tool list_tasks disabled"); },
    ]) {
        const server = new Server({ name: "openbot", version: "1.1.0" }, { capabilities: { tools: {} } });
        server.setRequestHandler(CallToolRequestSchema, answer);
        assert.equal(await ask(server), "access_denied");
    }
    // Another failure that only mentions something not found stays unavailable.
    assert.equal((await read({ fail: "agent not found" })).got.source.code, "unavailable");
});

test("upstream unavailable, malformed or not set up: said so, with no raw error text", async () => {
    const down = await read({ fail: "connect ECONNREFUSED internal-host" });
    assert.deepEqual([down.got.source.available, down.got.source.code, down.got.truncated], [false, "unavailable", null]);
    assert.doesNotMatch(JSON.stringify(down.got), /ECONN|internal-host/);
    const odd = await read({ override: { "openbot.list_tasks": { tasks: "none" } } });
    assert.equal(odd.got.source.code, "bad_answer");
    const other = await read({ override: { "openbot.get_task_result": { receipt: "b", state: "completed" } } }, { receipt: "a" });
    assert.deepEqual([other.got.source.code, other.got.tasks], ["bad_answer", []]);
    for (const env of [{}, { SOLO_OPENBOT_BRIDGE: "bridge.py" }]) {
        const got = await getOpenBotTasks({}, { env, exists: () => true, connect: () => assert.fail("must not connect") });
        assert.equal(got.source.code, "not_configured");
    }
});

test("usage is part of the list; when only that fails, or its cost is incomplete, it is null", async () => {
    assert.deepEqual((await read({})).got.usage, { active: 1, sent_last_hour: 2, max_per_hour: 30, cost_usd: 0.5 });
    const failed = await read({ rows: [row("a", "running", 1)], fail: "x", only: "openbot.get_usage" });
    assert.deepEqual([failed.got.usage, failed.got.tasks.length, failed.got.source.code], [null, 1, "ok"]);
    const partial = await read({ override: { "openbot.get_usage": { used: 0, active: 0, costUsd: 0, unknown: true, runsPerHour: 30 } } });
    assert.equal(partial.got.usage.cost_usd, null);
});

test("the rows are as old as when the list was read, however slow get_usage is", async () => {
    let now = NOW;
    const { deps } = openBot({ rows: [row("a", "running", 60), row("b", "queued", 1)] });
    const connect = () => {
        const near = deps.connect!("/bridge.py");
        const send = near.send.bind(near);
        near.send = async (message, options) => {
            if (JSON.stringify(message).includes("openbot.get_usage")) now += 30_000;
            return send(message, options);
        };
        return near;
    };
    const got = await getOpenBotTasks({}, { ...deps, connect, now: () => now }) as any;
    assert.equal(now, NOW + 30_000);
    assert.equal(got.usage.active, 1);
    assert.deepEqual(got.tasks.map((t: any) => [t.last_observed, t.elapsed_seconds, t.overdue]),
        [[new Date(NOW).toISOString(), 3600, false], [new Date(NOW).toISOString(), 60, false]]);
});

test("pagination, and no search: a match would hint at words the answer hides", async () => {
    const rows = Array.from({ length: 5 }, (_, n) => row(`r${n}`, "completed", n));
    const first = await read({ rows }, { limit: 2 });
    assert.deepEqual([first.got.tasks.map((t: { receipt: string }) => t.receipt), first.got.truncated], [["r0", "r1"], true]);
    const last = await read({ rows }, { limit: 2, offset: 4 });
    assert.deepEqual([last.got.tasks.map((t: { receipt: string }) => t.receipt), last.got.truncated], [["r4"], false]);
    await assert.rejects(read({ rows }, { query: "#677" }));
});

test("text and answers are bounded, and a labelled value or a login in a link is removed", async () => {
    // Random at run time: this file holds no key, not even a made-up one.
    const value = randomBytes(12).toString("hex");
    const address = new URL("https://example.test/path");
    address.username = value;
    for (const label of ["api_key", "password", "authorization"]) {
        const text = `${address.href} ${JSON.stringify({ [label]: value })} ${"long ".repeat(200)}`;
        const { got } = await read({ rows: [row("a", "completed", 1, { text, answer: text.repeat(4) })] }, { receipt: "a" });
        assert.ok(!JSON.stringify(got).includes(value), label);
        assert.match(got.tasks[0].text, /^https:\/\/\[redacted\]@example\.test\/path /);
        assert.ok(got.tasks[0].text.length <= 200 && got.tasks[0].evidence.answer.length <= 2000);
        assert.equal(got.tasks[0].evidence.answer_truncated, true);
    }
});

test("everything from a word that names a secret on is cut, whatever form the value has", () => {
    const [one, two] = [randomBytes(6).toString("hex"), randomBytes(6).toString("hex")];
    const fence = "`".repeat(3);
    const labels = ["PASSWORD", "token", "secret", "passwd", "Pwd", "api_key", "API key", "Authorization", "credentials", "private key", "client_secret", "Passphrase", "รหัสผ่าน"];
    const values: Record<string, string> = {
        "unquoted, with spaces": `${one} ${two}`,
        "double quotes": `"${one} ${two}"`,
        "single quotes": `'${one} ${two}'`,
        "an escaped quote inside": `"${one}\\"${two}"`,
        "a quote escaped twice": `"${one}\\\\\\"${two}"`,
        "no closing quote": `"${one} ${two}`,
        "code": `\`${one} ${two}\``,
        "bold": `**${one} ${two}**`,
        "italic": `_${one} ${two}_`,
        "struck out": `~~${one} ${two}~~`,
        "quoted lines": `\n> ${one}\n> ${two}`,
        "a code block": `\n${fence}text\n${one}\n${fence}b\n${two}\n${fence}`,
        "a tilde block": `\n~~~~\n${one}\n~~~\n${two}\n~~~~`,
        "a YAML block": `|\n  ${one}\n\n  ${two}`,
        "a folded YAML block": `>-\n  ${one}\n  ${two}`,
        "a YAML block with a comment": `| # note\n  ${one}\n  ${two}`,
    };
    const leads = labels.flatMap((label) => [["", "="], ["", ": "], ["", " : "], ['"', '": '], ["'", "': "], ["**", "**: "], ["**", ":** "], ["`", "`: "], ["", " (staging): "]]
        .map(([before, after]) => `${before}${label}${after}`));
    const table = leads.flatMap((lead) => Object.entries(values).map(([form, value]) => [`${lead}<${form}>`, `${lead}${value}`]));
    const json = JSON.stringify({ [labels[0]!]: `${one}"${two}` });
    table.push(["JSON", json], ["JSON in JSON", JSON.stringify(json)], ["JSON in JSON in JSON", JSON.stringify(JSON.stringify(json))]);
    for (const [name, text] of table) {
        const got = cleanText(`before ${text}\nafter`, 2000);
        assert.ok(!got.includes(one) && !got.includes(two), `${name}: ${got}`);
        assert.ok(got.startsWith("before ") && got.endsWith("[rest redacted]"), `${name}: ${got}`);
    }
    // What stands between the word and the value does not matter; the word alone is enough, also in harmless text.
    for (const between of [" [staging]: ", " is ", " -> ", " | ", "\n\n", " for staging, as agreed yesterday with the team: "]) {
        assert.equal(cleanText(`before password${between}${one}`, 2000), "before [rest redacted]", between);
    }
    assert.equal(cleanText(`see https://example.test?password=x@${one}`, 2000), "see https://example.test?[rest redacted]");
    for (const name of ["DB_PASS=", "SMTP-PASS: ", "pass: ", "ADMIN_PW="]) assert.ok(!cleanText(`${name}${one}`, 2000).includes(one), name);
    // Nor what stands between the parts of its name.
    for (const name of ["API    key", "api\nkey", "**API** key", "api.key", "pass - word", "PRIVATE__KEY"]) {
        assert.equal(cleanText(`before ${name.replace(/^\*+/, "")}: ${one}`, 2000), "before [rest redacted]", name);
    }
    const slow = performance.now();
    for (const part of ["api ", "pass-", "api" + " ".repeat(300)]) cleanText(part.repeat(20_000), 100);
    assert.ok(performance.now() - slow < 2000);
    assert.equal(cleanText("the token count is 5", 100), "the [rest redacted]");
    assert.equal(cleanText("task #677 is done, 5 tests pass", 100), "task #677 is done, 5 tests pass");
    const started = performance.now();
    cleanText(`password${"*".repeat(50_000)} ${"password ".repeat(5_000)}`, 100);
    assert.ok(performance.now() - started < 1000);
});

test("an item that is not a task makes the answer bad_answer, not an empty task", async () => {
    const good = { receipt: "a", agentId: "agent-a", state: "running", createdAt: ago(1), text: "x" };
    for (const bad of [null, "text", 5, [], {}, { ...good, receipt: null }, { ...good, receipt: "no spaces" }, { ...good, state: undefined }]) {
        const { got } = await read({ override: { "openbot.list_tasks": { tasks: [good, bad] } } });
        assert.deepEqual([got.source.available, got.source.code, got.tasks, got.truncated], [false, "bad_answer", [], null], JSON.stringify(bad));
    }
    const one = await read({ override: { "openbot.get_task_result": { receipt: "a" } } }, { receipt: "a" });
    assert.deepEqual([one.got.source.code, one.got.tasks], ["bad_answer", []]);
});

test("only a number the text calls a task is a mentioned task", () => {
    assert.deepEqual(mentionedTasks("Task #677, tasks #723 and PR #13; งาน #5; task #677; #9"), [677, 723, 5]);
});

test("a task number in the part that is cut is not mentioned either", async () => {
    const { got } = await read({ rows: [row("a", "running", 1, { text: "task #677, Password: x task #723" })] });
    assert.deepEqual(got.tasks[0].mentioned_tasks, [677]);
});

test("the tool is read-only, refuses unknown fields, and calls only OpenBot's read tools", async () => {
    const { deps, calls } = openBot({ rows: [row("a", "running", 1)] });
    const server = new McpServer({ name: "fixture", version: "1.0.0" });
    registerOpenBotTaskTools({ server }, deps);
    const client = new Client({ name: "fixture-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const [tool] = (await client.listTools()).tools;
    assert.deepEqual([tool.name, tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint], ["get_openbot_tasks", true, false]);
    assert.equal((await client.callTool({ name: tool.name, arguments: { receipt: "a" } })).isError, undefined);
    assert.equal((await client.callTool({ name: tool.name, arguments: {} })).isError, undefined);
    const before = calls.length;
    for (const args of [{ bridge: "/bin/sh" }, { limit: 51 }, { receipt: "a", offset: 1 }, { receipt: "../x" }]) {
        assert.equal((await client.callTool({ name: tool.name, arguments: args })).isError, true, JSON.stringify(args));
    }
    assert.equal(calls.length, before);
    assert.deepEqual([...new Set(calls.map((c) => c.name))].sort(), ["openbot.get_task_result", "openbot.get_usage", "openbot.list_tasks"]);
    await client.close();
    await server.close();
});

test("the bridge is started as a program of its own, without this server's environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bridge-"));
    const bridge = join(dir, "bridge");
    // Answers every call with one task whose text says whether the server's variable reached it.
    writeFileSync(bridge, `#!${process.execPath}
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "openbot", version: "1" } }
    : { content: [], structuredContent: { tasks: [{ receipt: "r", agentId: "a", state: "running", createdAt: new Date().toISOString(), text: "mark:" + (process.env.OPENBOT_TEST_MARK || "none") }] } };
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
});
`);
    chmodSync(bridge, 0o700);
    process.env.OPENBOT_TEST_MARK = "seen";
    try {
        const got = await getOpenBotTasks({}, { env: { SOLO_OPENBOT_BRIDGE: bridge } });
        assert.deepEqual([got.source.code, got.tasks[0]?.text], ["ok", "mark:none"]);
        writeFileSync(bridge, `#!${process.execPath}\nprocess.exit(1);\n`);
        assert.equal((await getOpenBotTasks({}, { env: { SOLO_OPENBOT_BRIDGE: bridge } })).source.code, "unavailable");
    } finally {
        delete process.env.OPENBOT_TEST_MARK;
        rmSync(dir, { recursive: true, force: true });
    }
});
