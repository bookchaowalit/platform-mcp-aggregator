import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { overrideTaskStoreForTests, type TaskStore } from "../src/task-store.js";
import { registerTasksTools } from "../src/tools/tasks.js";

let available: string[] = [];
let used: string[] = [];
let refused = "";
const server = new McpServer({ name: "reader-fixture", version: "1.0.0" });
const client = new Client({ name: "reader-client", version: "1.0.0" });
registerTasksTools({ server });

before(async () => {
    delete process.env.EMPIRE_AUTOMATION_TOKEN_LEGACY_MCP;
    delete process.env.EMPIRE_AUTOMATION_TOKEN_CLAUDE_TASK_READER;
    overrideTaskStoreForTests((automation) => {
        if (automation === refused) throw new Error(`refusing token file for ${automation}: run chmod 600`);
        if (!available.includes(automation)) throw new Error(`no token for automation "${automation}": set it`);
        used.push(automation);
        return { list: async () => [], lookup: async () => ({ as_of: "", items: [] }) } as unknown as TaskStore;
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
});
afterEach(() => { used = []; });
after(async () => {
    await client.close();
    await server.close();
    overrideTaskStoreForTests(null);
});

async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    return { error: result.isError === true, text: (result.content as Array<{ text: string }>)[0].text };
}
const READS: Array<[string, Record<string, unknown>]> = [["list_tasks", {}], ["get_tasks", { numbers: [1] }], ["task_sync_status", {}]];

test("the read tools use the read-only token, even where legacy-mcp has one", async () => {
    available = ["claude-task-reader", "legacy-mcp"];
    for (const [name, args] of READS) assert.equal((await call(name, args)).error, false, name);
    assert.deepEqual(used, ["claude-task-reader", "claude-task-reader", "claude-task-reader"]);
});

test("with the read-only token alone, a write tool fails before any request", async () => {
    available = ["claude-task-reader"];
    const { error, text } = await call("create_task", { title: "No" });
    assert.equal(error, true);
    assert.match(text, /no token for automation "legacy-mcp"/);
    assert.deepEqual(used, []);
});

test("where only legacy-mcp is set up, reads still work; with neither, the error names the reader", async () => {
    available = ["legacy-mcp"];
    assert.equal((await call("list_tasks")).error, false);
    assert.deepEqual(used, ["legacy-mcp"]);
    available = [];
    assert.match((await call("list_tasks")).text, /no token for automation "claude-task-reader"/);
});

test("a legacy token file that is refused says why, not that the reader is missing", async () => {
    available = [];
    refused = "legacy-mcp";
    try {
        assert.match((await call("list_tasks")).text, /refusing token file for legacy-mcp/);
    } finally {
        refused = "";
    }
});

test("a legacy token given in the environment wins over a reader file, not over a reader given there too", async () => {
    available = ["claude-task-reader", "legacy-mcp"];
    process.env.EMPIRE_AUTOMATION_TOKEN_LEGACY_MCP = "x";
    try {
        await call("list_tasks");
        process.env.EMPIRE_AUTOMATION_TOKEN_CLAUDE_TASK_READER = "x";
        await call("list_tasks");
        assert.deepEqual(used, ["legacy-mcp", "claude-task-reader"]);
    } finally {
        delete process.env.EMPIRE_AUTOMATION_TOKEN_LEGACY_MCP;
        delete process.env.EMPIRE_AUTOMATION_TOKEN_CLAUDE_TASK_READER;
    }
});
