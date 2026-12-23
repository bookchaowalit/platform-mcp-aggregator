import "./empty-ops-root.js";
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automationToken, openTaskStore, overrideTaskStoreForTests, type TaskStore } from "../src/task-store.js";
import { registerTasksTools } from "../src/tools/tasks.js";

let available: string[] = [];
let used: string[] = [];
let refused = "";
const server = new McpServer({ name: "reader-fixture", version: "1.0.0" });
const client = new Client({ name: "reader-client", version: "1.0.0" });
registerTasksTools({ server });

before(async () => {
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

test("without a legacy-mcp token the read tools use the read-only one", async () => {
    available = ["claude-task-reader"];
    for (const [name, args] of READS) assert.equal((await call(name, args)).error, false, name);
    assert.deepEqual(used, ["claude-task-reader", "claude-task-reader", "claude-task-reader"]);
});

test("where legacy-mcp has a token, reads use the same one as writes", async () => {
    available = ["claude-task-reader", "legacy-mcp"];
    for (const [name, args] of READS) assert.equal((await call(name, args)).error, false, name);
    assert.deepEqual(used, ["legacy-mcp", "legacy-mcp", "legacy-mcp"]);
});

test("with the read-only token alone, a write tool fails before any request", async () => {
    available = ["claude-task-reader"];
    const { error, text } = await call("create_task", { title: "No" });
    assert.equal(error, true);
    assert.match(text, /no token for automation "legacy-mcp"/);
    assert.deepEqual(used, []);
});

test("with no token at all, the error names the reader", async () => {
    available = [];
    assert.match((await call("list_tasks")).text, /no token for automation "claude-task-reader"/);
});

test("a legacy token file that is refused says why; the reader does not hide it", async () => {
    available = ["claude-task-reader"];
    refused = "legacy-mcp";
    try {
        assert.match((await call("list_tasks")).text, /refusing token file for legacy-mcp/);
    } finally {
        refused = "";
    }
});

test("a blank file counts as none, and the next place is tried", () => {
    const root = mkdtempSync(join(tmpdir(), "blank-"));
    try {
        const local = join(root, ".runtime", "automation-tokens");
        const home = join(root, ".config", "empire-platform", "tokens");
        for (const dir of [local, home]) mkdirSync(dir, { recursive: true });
        writeFileSync(join(local, "legacy-mcp.jwt"), " \n", { mode: 0o600 });
        assert.throws(() => automationToken("legacy-mcp", {}, root, root), /no token for automation/);
        writeFileSync(join(home, "legacy-mcp.jwt"), "made-up\n", { mode: 0o600 });
        assert.equal(automationToken("legacy-mcp", {}, root, root), "made-up");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("a token folder that cannot be opened is an error, not a missing token", { skip: process.getuid?.() === 0 }, () => {
    const root = mkdtempSync(join(tmpdir(), "closed-"));
    const local = join(root, ".runtime", "automation-tokens");
    mkdirSync(local, { recursive: true });
    chmodSync(local, 0o000);
    try {
        assert.throws(() => automationToken("legacy-mcp", {}, root, root), { code: "EACCES" });
    } finally {
        chmodSync(local, 0o700);
        rmSync(root, { recursive: true, force: true });
    }
});

test("the installed reader token goes to the address it was tried at only", async () => {
    const home = mkdtempSync(join(tmpdir(), "address-"));
    const config = join(home, ".config", "empire-platform");
    const url = "https://gateway.bookchaowalit.com/v1/empire-platform";
    const clientFile = (address: string) => writeFileSync(join(config, "client.env"),
        `SOLO_EMPIRE_TASKS_BACKEND=api\nEMPIRE_TASKS_API=${address}\n`, { mode: 0o600 });
    const before = process.env.HOME;
    mkdirSync(join(config, "tokens"), { recursive: true });
    writeFileSync(join(config, "tokens", "claude-task-reader.jwt"), "made-up\n", { mode: 0o600 });
    process.env.HOME = home;
    overrideTaskStoreForTests(null);
    try {
        const open = (env: NodeJS.ProcessEnv) => openTaskStore("claude-task-reader", { env });
        const own = { EMPIRE_AUTOMATION_TOKEN_CLAUDE_TASK_READER: "made-up-too" };
        for (const address of [url, `${url}/`, url.replace(".com/", ".com:443/"), `"${url} "`]) {
            clientFile(address);
            const sent: string[] = [];
            const fetch = (async (target: unknown) => {
                sent.push(String(target));
                throw new Error("offline");
            }) as never;
            await assert.rejects(openTaskStore("claude-task-reader", { env: {}, fetch }).lookup([1]));
            assert.ok(sent.length > 0 && sent.every((target) => target.startsWith(`${url}/v1/tasks`)), `${address}: ${sent}`);
        }
        const elsewhere = { EMPIRE_TASKS_API: "https://other.test/v1/empire-platform" };
        assert.throws(() => open(elsewhere), /token file is only for/);
        assert.ok(open({ ...elsewhere, ...own }));
        for (const address of ["https://gateway.bookchaowalit.com.other.test/v1/empire-platform",
            "https://gateway.bookchaowalit.com@other.test/v1/empire-platform", url.replace(".com/", ".com:8443/"), `${url}-2`]) {
            clientFile(address);
            assert.throws(() => open({}), /token file is only for/, address);
        }
        assert.ok(open(own));
    } finally {
        process.env.HOME = before;
        rmSync(home, { recursive: true, force: true });
    }
});
