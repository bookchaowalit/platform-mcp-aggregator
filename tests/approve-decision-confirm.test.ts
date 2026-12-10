import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { FORM_APPROVER, registerDecisionsTools } from "../src/tools/decisions.js";

// 2026-12-09 audit: approve_decision was an ordinary tool, so an agent could record "human"
// approval itself and queue the declared action. Now only the owner's yes in a form approves.

afterEach(() => {
    delete process.env.EMPIRE_MCP_CONFIRM;
});

type Answer = { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

async function connect(answer?: Answer, opts: { changeAfterAsk?: boolean } = {}) {
    const calls: string[][] = [];
    let decision = { id: 7, title: "Raise price", domain: "revenue", action_type: "update_price", updated_at: "t1" };
    const runPyScript = async (_script: string, args: string[] = []) => {
        calls.push(args);
        if (args[0] === "show") return { decision: { ...decision } };
        if (args[0] === "approve") return { success: true, actor: args[args.indexOf("--actor") + 1] };
        throw new Error(`unexpected ${args[0]}`);
    };
    const server = new McpServer({ name: "approve-fixture", version: "1.0.0" });
    registerDecisionsTools({ server, runPyScript, scriptsDir: "/nonexistent" } as any);
    const asked: string[] = [];
    const client = new Client(
        { name: "approve-client", version: "1.0.0" },
        answer === undefined ? {} : { capabilities: { elicitation: {} } },
    );
    if (answer !== undefined) {
        client.setRequestHandler(ElicitRequestSchema, async (request) => {
            asked.push(request.params.message);
            if (opts.changeAfterAsk) decision = { ...decision, updated_at: "t2" };
            return answer;
        });
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    async function approve(args: Record<string, unknown>) {
        const result = await client.callTool({ name: "approve_decision", arguments: args });
        const text = (result.content as Array<{ type: string; text: string }>)[0].text;
        return { error: result.isError === true, data: JSON.parse(text) };
    }
    const approved = () => calls.filter((c) => c[0] === "approve");
    return { approve, asked, approved, close: () => Promise.all([client.close(), server.close()]) };
}

test("a ticked yes approves, recorded as the form approver whatever actor the agent sends", async () => {
    const c = await connect({ action: "accept", content: { confirm: true } });
    const out = await c.approve({ decision_id: 7, confirm: true, actor: "human" });
    assert.equal(out.error, false);
    assert.equal(c.asked.length, 1);
    assert.match(c.asked[0], /Approve decision 7 "Raise price"/);
    assert.deepEqual(c.approved(), [["approve", "7", "--confirm", "--actor", FORM_APPROVER]]);
    await c.close();
});

test("a client without confirmation forms cannot approve, even with EMPIRE_MCP_CONFIRM=off", async () => {
    for (const mode of [undefined, "ask", "off"]) {
        if (mode === undefined) delete process.env.EMPIRE_MCP_CONFIRM;
        else process.env.EMPIRE_MCP_CONFIRM = mode;
        const c = await connect();
        const out = await c.approve({ decision_id: 7, confirm: true });
        assert.equal(out.error, true, String(mode));
        assert.equal(out.data.success, false);
        assert.deepEqual(c.approved(), []);
        await c.close();
    }
});

for (const [label, answer] of [
    ["unticked", { action: "accept", content: { confirm: false } }],
    ["decline", { action: "decline" }],
    ["cancel", { action: "cancel" }],
] as const) {
    test(`${label} does not approve`, async () => {
        const c = await connect(answer as Answer);
        const out = await c.approve({ decision_id: 7, confirm: true });
        assert.equal(out.error, true);
        assert.deepEqual(c.approved(), []);
        await c.close();
    });
}

test("a decision that changed after it was shown is not approved", async () => {
    const c = await connect({ action: "accept", content: { confirm: true } }, { changeAfterAsk: true });
    const out = await c.approve({ decision_id: 7, confirm: true });
    assert.equal(out.error, true);
    assert.match(out.data.error, /changed after it was shown/);
    assert.deepEqual(c.approved(), []);
    await c.close();
});

test("confirm=false asks nobody and changes nothing", async () => {
    const c = await connect({ action: "accept", content: { confirm: true } });
    const out = await c.approve({ decision_id: 7, confirm: false });
    assert.equal(out.data.success, false);
    assert.deepEqual(c.asked, []);
    assert.deepEqual(c.approved(), []);
    await c.close();
});
