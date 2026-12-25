import "./empty-ops-root.js";
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { overrideTaskStoreForTests, type TaskStore } from "../src/task-store.js";
import { registerTaskFlowTools } from "../src/tools/task-flow.js";

// get_task_flow reads the Tasks API the way list_tasks does: the automation token, else the read-only reader.
let available: string[] = [];
let used: string[] = [];
const server = new McpServer({ name: "task-flow-reader-fixture", version: "1.0.0" });
const client = new Client({ name: "task-flow-reader-client", version: "1.0.0" });
// No hub runner in this test: a dry run would reach the real one. A failing runner leaves its sources as observed.
registerTaskFlowTools({ server }, { askRunner: async () => { throw new Error("no runner in this test"); } });

before(async () => {
    overrideTaskStoreForTests((automation) => {
        if (!available.includes(automation)) throw new Error(`no token for automation "${automation}": set it`);
        used.push(automation);
        return {
            list: async () => [{ id: 5, title: "agent task", status: "blocked", tags: ["agent:claude"], updated_at: null }],
            lookup: async (numbers: number[]) => ({
                as_of: "2026-12-25T00:00:00.000Z",
                items: numbers.map((n) => ({
                    number: n, outcome: n === 5 ? "found" : "not_found", uuid: null, task: null,
                    dependencies: [], dependencies_truncated: false,
                    blocked_by: n === 5 ? [4] : [], blocked_reasons: n === 5 ? ["waits for #4"] : [],
                    links: [], links_truncated: false,
                })),
            }),
        } as unknown as TaskStore;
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

async function flow(args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name: "get_task_flow", arguments: args });
    return result.structuredContent as {
        sources: Record<string, { available: boolean }>;
        tasks: Array<{ task: number; stage: string | null; blocker: string; task_status: string | null; stages?: Array<{ stage: string; state: string }> }>;
        summary: { tasks: number };
    };
}

test("only the read-only reader token: the Tasks API is read, not reported unavailable", async () => {
    available = ["claude-task-reader"];
    const got = await flow({ task: 5 });
    assert.deepEqual(used, ["claude-task-reader", "claude-task-reader"]);
    assert.equal(got.sources.tasks.available, true);
    assert.equal(got.tasks[0].task_status, "blocked");
});

test("the automation token is used when it exists; the reader is not used beside it", async () => {
    available = ["legacy-mcp", "claude-task-reader"];
    await flow({});
    assert.deepEqual([...new Set(used)], ["legacy-mcp"]);
});

test("no token at all: the Tasks API is reported unavailable and the answer still comes back", async () => {
    available = [];
    const got = await flow({});
    assert.equal(got.sources.tasks.available, false);
    assert.equal(got.summary.tasks, 0);
});

test("the Tasks API's dependency lookup gives the prerequisites with no hub observations", async () => {
    available = ["claude-task-reader"];
    const got = await flow({ task: 5 });
    const prerequisites = got.tasks[0].stages!.find((s) => s.stage === "prerequisites")!;
    assert.deepEqual([got.tasks[0].stage, prerequisites.state], ["prerequisites", "waiting"]);
    assert.equal(got.tasks[0].blocker, "waiting on #4 (status unknown)");
});
