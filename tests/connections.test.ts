import "./empty-ops-root.js";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { listConnections } from "../src/connections.js";
import { registerCronTools } from "../src/tools/cron.js";

const TOKEN = "EMPIRE_AUTOMATION_TOKEN_LEGACY_MCP";
const SERVICES = ["tasks", "habits", "goals", "projects", "roles-skills", "operating", "intake", "automation", "crm-ledger"];
const realFetch = globalThis.fetch;
let home = "";

before(() => {
    globalThis.fetch = (() => { throw new Error("no network call is allowed"); }) as typeof fetch;
    for (const key of Object.keys(process.env)) if (/^(EMPIRE_|SOLO_EMPIRE_)/.test(key)) delete process.env[key];
});
beforeEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = mkdtempSync(join(tmpdir(), "connections-"));
    process.env.HOME = home;
});
after(() => {
    globalThis.fetch = realFetch;
    rmSync(home, { recursive: true, force: true });
});

function put(path: string, content: string, mode = 0o600) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content, { mode });
}
const find = (env: NodeJS.ProcessEnv, service: string) => listConnections(env).find((c) => c.service === service)!;

test("nothing configured: every service names all its settings", () => {
    const all = listConnections({});
    assert.deepEqual(all.map((c) => c.service), SERVICES);
    assert.ok(all.every((c) => !c.configured && c.unusable.length === 0));
    assert.deepEqual(find({}, "tasks").missing, ["SOLO_EMPIRE_TASKS_BACKEND", "EMPIRE_TASKS_API", TOKEN]);
    assert.deepEqual(find({}, "roles-skills").missing, ["EMPIRE_ROLES_SKILLS_API", TOKEN]);
    assert.deepEqual(find({}, "crm-ledger").missing, ["EMPIRE_CRM_LEDGER_API", "EMPIRE_CRM_LEDGER_TOKEN"]);
});

test("some configured, from the environment, the client file and the token files", () => {
    put(".config/empire-platform/client.env", "EMPIRE_GOALS_API=https://goals.test\nEMPIRE_CRM_LEDGER_API=https://crm.test\n");
    put(".config/empire-platform/tokens/legacy-mcp.jwt", "made-up\n");
    const env = { EMPIRE_HABITS_API: "https://habits.test" };
    assert.deepEqual(listConnections(env).filter((c) => c.configured).map((c) => c.service), ["habits", "goals"]);
    assert.deepEqual(find(env, "projects").missing, ["EMPIRE_PROJECTS_API"]);
    assert.deepEqual(find(env, "crm-ledger").missing, ["EMPIRE_CRM_LEDGER_TOKEN"]);
    put(".config/solo-crm/income.token", "made-up\n");
    assert.equal(find(env, "crm-ledger").configured, true);
});

test("tasks can be read with the reader's token, its file at its own address only", () => {
    const env = { SOLO_EMPIRE_TASKS_BACKEND: "api", EMPIRE_TASKS_API: "https://gateway.bookchaowalit.com/v1/empire-platform" };
    assert.deepEqual(find(env, "tasks").missing, [TOKEN]);
    put(".config/empire-platform/tokens/claude-task-reader.jwt", "made-up\n");
    assert.equal(find(env, "tasks").configured, true);
    assert.deepEqual(find(env, "goals").missing, ["EMPIRE_GOALS_API", TOKEN]);
    assert.deepEqual(find({ ...env, EMPIRE_TASKS_API: "https://other.test" }, "tasks").missing, [TOKEN]);
});

test("a setting that is there but refused is unusable, not missing", () => {
    const env = { SOLO_EMPIRE_TASKS_BACKEND: "sqlite", EMPIRE_TASKS_API: "http://plain.test", [TOKEN]: "made-up" };
    assert.deepEqual(find(env, "tasks"), {
        service: "tasks", configured: false, missing: [], unusable: ["SOLO_EMPIRE_TASKS_BACKEND", "EMPIRE_TASKS_API"],
    });
    put(".config/empire-platform/tokens/legacy-mcp.jwt", "made-up\n", 0o644);
    assert.deepEqual(find({ EMPIRE_GOALS_API: "https://goals.test" }, "goals").unusable, [TOKEN]);
});

test("system_health answers with connections and no value, also when the script fails", async () => {
    Object.assign(process.env, {
        SOLO_EMPIRE_TASKS_BACKEND: "value-backend", EMPIRE_TASKS_API: "https://value-tasks.test", EMPIRE_GOALS_API: "value-not-a-url",
        EMPIRE_CRM_LEDGER_API: "https://value-crm.test", EMPIRE_CRM_LEDGER_TOKEN: "value-ledger", [TOKEN]: "value-token",
    });
    let run: () => Promise<unknown> = async () => ({ status: "ok" });
    const server = new McpServer({ name: "test", version: "0" });
    registerCronTools({ server, runPyScript: () => run(), scriptsDir: "/nowhere" });
    const client = new Client({ name: "client", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = async () => {
        const result = await client.callTool({ name: "system_health", arguments: {} });
        const text = (result.content as Array<{ text: string }>)[0].text;
        assert.doesNotMatch(text, /value-/);
        const { connections, ...health } = JSON.parse(text);
        assert.deepEqual(connections, listConnections());
        assert.equal(connections.find((c: { service: string }) => c.service === "crm-ledger").configured, true);
        return { isError: Boolean(result.isError), health };
    };
    try {
        assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["system_health"]);
        assert.deepEqual(await call(), { isError: false, health: { status: "ok" } });
        run = async () => [1];
        assert.deepEqual(await call(), { isError: false, health: { health: [1] } });
        run = async () => { throw new Error("script not found"); };
        assert.deepEqual(await call(), { isError: true, health: { error: "script not found" } });
    } finally {
        await client.close();
        await server.close();
    }
});
