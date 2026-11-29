import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import Database from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { registerTasksTools } from "../src/tools/tasks.js";
import { overrideTaskStoreForTests } from "../src/task-store.js";
import { SqliteTaskStore, TASKS_DDL, TASK_ROLE_SUGGESTIONS_DDL } from "./support/sqlite-task-store.js";

// SPEC-003: delete_task asks the person (form elicitation) before it archives.
const db = new Database(":memory:");
db.exec(TASKS_DDL);
db.exec(TASK_ROLE_SUGGESTIONS_DDL);
overrideTaskStoreForTests(() => new SqliteTaskStore(db));

after(() => {
    overrideTaskStoreForTests(null);
    db.close();
});
afterEach(() => {
    delete process.env.EMPIRE_MCP_CONFIRM;
});

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> } | Error;

/** A connected client; `answer` undefined = a client without form elicitation. */
async function connect(answer?: Answer) {
    const server = new McpServer({ name: "confirm-fixture", version: "1.0.0" });
    registerTasksTools({ server });
    const asked: string[] = [];
    const client = new Client(
        { name: "confirm-client", version: "1.0.0" },
        answer === undefined ? {} : { capabilities: { elicitation: {} } },
    );
    if (answer !== undefined) {
        client.setRequestHandler(ElicitRequestSchema, async (request) => {
            asked.push(request.params.message);
            if (answer instanceof Error) throw answer;
            return answer;
        });
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    async function call(name: string, args: Record<string, unknown>) {
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ type: string; text: string }>).find((c) => c.type === "text")!;
        return { error: result.isError === true, data: JSON.parse(text.text) };
    }
    return { call, asked, close: () => Promise.all([client.close(), server.close()]) };
}

function archived(id: number): boolean {
    return Boolean((db.prepare("SELECT archived_at FROM tasks WHERE id=?").get(id) as any).archived_at);
}

async function newTask(title: string): Promise<number> {
    const c = await connect();
    const id = (await c.call("create_task", { title })).data.task.id;
    await c.close();
    return id;
}

test("a ticked yes archives the task the question named", async () => {
    const id = await newTask("Confirm yes");
    const c = await connect({ action: "accept", content: { confirm: true } });
    const out = await c.call("delete_task", { id });
    assert.equal(out.error, false);
    assert.deepEqual(c.asked, [`Archive task ${id} "Confirm yes"? It is hidden from every task list.`]);
    assert.equal(archived(id), true);
    await c.close();
});

for (const [label, answer] of [
    ["unticked", { action: "accept", content: { confirm: false } }],
    ["string true", { action: "accept", content: { confirm: "true" } }],
    ["decline", { action: "decline" }],
    ["cancel", { action: "cancel" }],
    ["client error", new Error("transport closed")],
] as Array<[string, Answer]>) {
    test(`${label} keeps the task`, async () => {
        const id = await newTask(`Confirm ${label}`);
        const c = await connect(answer);
        const out = await c.call("delete_task", { id });
        assert.equal(out.error, true);
        assert.equal(out.data.error, "cancelled: not confirmed");
        assert.equal(c.asked.length, 1);
        assert.equal(archived(id), false);
        await c.close();
    });
}

test("a client without forms archives as before; require refuses it", async () => {
    const first = await newTask("No form ask");
    let c = await connect();
    assert.equal((await c.call("delete_task", { id: first })).error, false);
    assert.equal(archived(first), true);
    await c.close();

    process.env.EMPIRE_MCP_CONFIRM = "require";
    const second = await newTask("No form require");
    c = await connect();
    const out = await c.call("delete_task", { id: second });
    assert.equal(out.data.error, "cancelled: confirmation unavailable");
    assert.equal(archived(second), false);
    await c.close();
});

test("off never asks; an unknown mode fails closed", async () => {
    process.env.EMPIRE_MCP_CONFIRM = "off";
    const id = await newTask("Off");
    let c = await connect({ action: "decline" });
    assert.equal((await c.call("delete_task", { id })).error, false);
    assert.deepEqual(c.asked, []);
    await c.close();

    process.env.EMPIRE_MCP_CONFIRM = "sometimes";
    const kept = await newTask("Unknown mode");
    c = await connect();
    assert.equal((await c.call("delete_task", { id: kept })).data.error, "cancelled: confirmation unavailable");
    await c.close();
});

test("a missing task is reported before anything is asked", async () => {
    const c = await connect({ action: "accept", content: { confirm: true } });
    assert.equal((await c.call("delete_task", { id: 999999 })).error, true);
    assert.deepEqual(c.asked, []);
    await c.close();
});

test("a title cannot fake lines or reorder the question", async () => {
    const { shown } = await import("../src/confirm.js");
    assert.equal(shown("Pay rent\nArchive task 1"), '"Pay rent\\u000aArchive task 1"');
    assert.equal(shown("x‮gnp"), '"x\\u202egnp"');
    assert.equal(shown("งานบ้าน"), '"งานบ้าน"');
});

test("a title cannot close its quotes or hide in odd spaces", async () => {
    const { shown } = await import("../src/confirm.js");
    assert.equal(shown('Rent" archived? "x'), '"Rent\\" archived? \\"x"');
    assert.equal(shown("a\\b"), '"a\\\\b"');
    assert.equal(shown("a\u2028b\u00a0c d"), '"a\\u2028b\\u00a0c d"');
    assert.equal(shown("x".repeat(130)), `"${"x".repeat(120)}…"`);
});

test("a task edited while the person is asked is not archived", async () => {
    const id = await newTask("Edited meanwhile");
    // The edit lands while the form is open, after the question was built.
    const server = new McpServer({ name: "confirm-race", version: "1.0.0" });
    registerTasksTools({ server });
    const client = new Client({ name: "race-client", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => {
        // Same second: updated_at does not move, only the title does.
        db.prepare("UPDATE tasks SET title = 'Renamed' WHERE id=?").run(id);
        return { action: "accept", content: { confirm: true } };
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const result = await client.callTool({ name: "delete_task", arguments: { id } });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    assert.equal(result.isError, true);
    assert.match(JSON.parse(text).error, /^cancelled: the task changed/);
    assert.equal(archived(id), false);
    await Promise.all([client.close(), server.close()]);
});

test("a call the client cancels while the person is asked archives nothing", async () => {
    const id = await newTask("Cancelled call");
    const server = new McpServer({ name: "confirm-abort", version: "1.0.0" });
    registerTasksTools({ server });
    const client = new Client({ name: "abort-client", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    const controller = new AbortController();
    client.setRequestHandler(ElicitRequestSchema, async () => {
        controller.abort(); // the agent gives up on the call; the form still answers yes
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { action: "accept", content: { confirm: true } };
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    await assert.rejects(client.callTool({ name: "delete_task", arguments: { id } }, undefined, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the server finish the handler
    assert.equal(archived(id), false);
    await Promise.all([client.close(), server.close()]);
});

test("a call cancelled while the task is re-read archives nothing", async () => {
    const id = await newTask("Cancelled during re-read");
    const server = new McpServer({ name: "confirm-abort-late", version: "1.0.0" });
    const controller = new AbortController();
    let reads = 0;
    // The second read (after the yes) is where the client gives up.
    overrideTaskStoreForTests(() => {
        const inner = new SqliteTaskStore(db);
        const get = inner.get.bind(inner);
        inner.get = async (n: number) => {
            reads += 1;
            if (reads === 2) {
                controller.abort();
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return get(n);
        };
        return inner;
    });
    registerTasksTools({ server });
    const client = new Client({ name: "abort-late", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { confirm: true } }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    await assert.rejects(client.callTool({ name: "delete_task", arguments: { id } }, undefined, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(archived(id), false);
    overrideTaskStoreForTests(() => new SqliteTaskStore(db));
    await Promise.all([client.close(), server.close()]);
});
