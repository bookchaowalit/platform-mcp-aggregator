import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiTaskStore, overrideTaskStoreForTests, type FetchLike } from "../src/task-store.js";
import { registerTasksTools } from "../src/tools/tasks.js";

const TOTAL = 205;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const task = (n: number) => ({
    id: uuid(n), number: n, title: `Task ${n}`, status: "todo", priority: n % 50 === 0 ? 1 : 3, tags: [], reminder_sent: false,
    is_recurring_instance: false, progress_percent: 0, actual_minutes: 0,
    created_at: "2026-12-22T00:00:00Z", updated_at: "2026-12-22T00:00:00Z",
});
const seen: Array<{ method: string; url: URL }> = [];
let oldApi = false;
let refusal: { status: number; reason: string } | null = null;

const api: FetchLike = async (address, init) => {
    const url = new URL(address);
    seen.push({ method: init.method, url });
    const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
    if (refusal) return answer(refusal.status, { detail: { reason: refusal.reason } });
    if (url.pathname === "/v1/tasks/lookup") {
        const items = url.searchParams.getAll("numbers").map(Number).map((number) => (number <= TOTAL
            ? {
                number, outcome: "found", task: task(number), links: [], links_truncated: false, dependencies_truncated: false,
                dependencies: [{ number: 1, title: "Task 1", status: "todo", dependency_type: "finish_to_start", finished: false }],
                blocked_by: [1], blocked_reasons: ["waiting_on_dependencies"],
            }
            : { number, outcome: "not_found", task: null, links: [], links_truncated: false, dependencies_truncated: false, dependencies: [], blocked_by: [], blocked_reasons: [] }));
        return answer(200, { as_of: "2026-12-23T04:00:00Z", items });
    }
    const from = Number(url.searchParams.get("after") ?? 0);
    const size = Number(url.searchParams.get("limit"));
    assert.ok(size <= 200, "the API refuses larger pages");
    const all = Array.from({ length: TOTAL }, (_, i) => task(i + 1)).filter((t) => t.number > from && t.priority <= Number(url.searchParams.get("priority_max") ?? 5));
    if (oldApi) return answer(200, { items: all.slice(0, size) });
    if (url.searchParams.get("order") === "-number") all.reverse();
    const before = Number(url.searchParams.get("before") ?? Infinity);
    const rest = all.filter((t) => t.number < before);
    const items = rest.slice(0, size);
    return answer(200, { items, next_cursor: rest.length > size ? items[size - 1].number : null });
};

const server = new McpServer({ name: "lookup-fixture", version: "1.0.0" });
const client = new Client({ name: "lookup-client", version: "1.0.0" });
registerTasksTools({ server });

before(async () => {
    overrideTaskStoreForTests(() => new ApiTaskStore("http://tasks.test", "fixture", { fetch: api }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
});

after(async () => {
    await client.close();
    await server.close();
    overrideTaskStoreForTests(null);
});

async function tool(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    return { error: result.isError === true, text };
}

test("get_tasks reads several numbers in one request and never claims a run", async () => {
    seen.length = 0;
    const { error, text } = await tool("get_tasks", { numbers: [7, 999] });
    assert.equal(error, false, text);
    const { as_of, items } = JSON.parse(text);
    assert.equal(as_of, "2026-12-23T04:00:00Z");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "GET");
    assert.deepEqual([items[0].uuid, items[0].task.id, items[0].blocked_by], [uuid(7), 7, [1]]);
    assert.deepEqual(items[0].execution, { status: "unknown", host: null });
    assert.deepEqual([items[1].outcome, items[1].task, items[1].uuid], ["not_found", null, null]);
    assert.equal("execution" in items[1], false);
});

test("get_tasks refuses empty, negative and unbounded input before calling the API", async () => {
    seen.length = 0;
    for (const numbers of [[], [-1], [1.5], Array.from({ length: 101 }, (_, i) => i)]) {
        const refused = await tool("get_tasks", { numbers }).then((r) => r.error, () => true);
        assert.equal(refused, true);
    }
    assert.equal(seen.length, 0);
});

test("a refusal by the API reaches the caller as an error, not as missing tasks", async () => {
    try {
        for (const [status, reason] of [[401, "invalid token"], [403, "scope_insufficient"], [429, "error"]] as const) {
            refusal = { status, reason };
            const { error, text } = await tool("get_tasks", { numbers: [7] });
            assert.equal(error, true);
            assert.match(text, new RegExp(`${status}: ${reason}`));
        }
    } finally {
        refusal = null;
    }
});

test("list_tasks walks past 200 tasks newest first, and keeps its default answer", async () => {
    const walked: number[] = [];
    let cursor: number | null = null;
    seen.length = 0;
    do {
        const { text } = await tool("list_tasks", { newest_first: true, limit: 100, ...(cursor === null ? {} : { cursor }) });
        const page = JSON.parse(text);
        walked.push(...page.tasks.map((t: { id: number }) => t.id));
        assert.ok(page.next_cursor === null || cursor === null || page.next_cursor < cursor, "the cursor must move");
        cursor = page.next_cursor;
    } while (cursor !== null);
    assert.deepEqual(walked, Array.from({ length: TOTAL }, (_, i) => TOTAL - i));
    assert.equal(seen.length, 3); // one request a page

    const plain = JSON.parse((await tool("list_tasks", {})).text);
    assert.deepEqual([Object.keys(plain), plain.total], [["total", "tasks"], 50]);
    assert.equal((await tool("list_tasks", { cursor: 5 })).error, true);
});

test("newest first with an exact priority reads one API page a call and stops at the end", async () => {
    seen.length = 0;
    const page = async (args: Record<string, unknown>) =>
        JSON.parse((await tool("list_tasks", { newest_first: true, priority: 1, limit: 3, ...args })).text);
    const first = await page({});
    assert.deepEqual([first.tasks.map((t: { id: number }) => t.id), first.next_cursor], [[200, 150, 100], 100]);
    const last = await page({ cursor: first.next_cursor });
    assert.deepEqual([last.tasks.map((t: { id: number }) => t.id), last.next_cursor], [[50], null]);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map(({ url }) => [url.searchParams.get("priority_max"), url.searchParams.get("limit")]), [["1", "3"], ["1", "3"]]);
    const none = await page({ priority: 5 });
    assert.deepEqual([none.tasks, none.next_cursor], [[], 194]); // 12 looked through for a page of 3
    assert.deepEqual((await page({ priority: 2.5 })).tasks, []);
    const fraction = await page({ priority: undefined, limit: 2.5 });
    assert.equal(fraction.tasks.length, 2);
});

test("an API without newest-first pages gives an error, not the oldest tasks", async () => {
    oldApi = true;
    try {
        const { error, text } = await tool("list_tasks", { newest_first: true });
        assert.equal(error, true);
        assert.match(text, /does not support newest-first/);
        assert.equal((await tool("list_tasks", {})).error, false);
    } finally {
        oldApi = false;
    }
});
