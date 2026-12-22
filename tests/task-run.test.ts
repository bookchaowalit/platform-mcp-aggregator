import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readAnswer, RunTaskInputError, runTaskNow, type RunTaskDeps } from "../src/task-run.js";
import { registerTaskRunTools } from "../src/tools/task-run.js";

const RUNNER = "/hub/infra/scripts/agent/agent_task_now.py";
const PR = "https://github.com/example/site/pull/9";

/** The hub runner's answers (agent_task_now.py), one per case of the contract. */
const base = { requested_host: "auto", host: "mac", request_id: "r1", run: {}, dry_run: false };
const FIXTURES: Record<string, Record<string, unknown>> = {
    eligible: { ...base, task: 677, outcome: "eligible", blocker: "", dry_run: true, run: { branch: "agents/task-t677", repo: "example/site" }, next_action: "send the same request without dry_run to start it" },
    started: { ...base, task: 677, outcome: "started", blocker: "", run: { branch: "agents/task-t677", log: "/state/agent-tasks.now.log" }, next_action: "ask again with the same request id" },
    duplicate: { ...base, task: 677, outcome: "opened", blocker: "", duplicate: true, run: { branch: "agents/task-t677", pr: PR }, next_action: "nothing" },
    duplicate_other_task: { ...base, task: 677, outcome: "invalid_request", blocker: "this request id was used for task #675", next_action: "send a new id" },
    invalid_task: { ...base, task: 404, outcome: "invalid_task", blocker: "there is no task #404", next_action: "check the number" },
    waiting_prerequisites: { ...base, task: 677, outcome: "waiting_prerequisites", blocker: "waiting on #670, #664", waiting_on: [670, 664], next_action: "finish them first" },
    runner_paused: { ...base, task: 677, outcome: "runner_paused", blocker: "the agent-tasks loop is paused on the Mac", next_action: "resume the loop" },
    daily_quota: { ...base, task: 677, outcome: "quota_exhausted", blocker: "6 owner tasks in the last 24 hours (the limit is 6)", next_action: "wait" },
    open_pr: { ...base, task: 677, outcome: "waiting_pr", blocker: "its pull request is waiting for review and merge", run: { pr: PR }, next_action: "wait for the pull request" },
    host_unavailable: { ...base, task: 677, outcome: "host_unavailable", blocker: "only the Mac starts a task by number", requested_host: "mac", host: "wsl", next_action: "check that machine" },
};

function deps(answer: string | Error, calls: string[][] = []): RunTaskDeps {
    return {
        env: { SOLO_AGENT_TASK_RUNNER: RUNNER, PYTHON: "python3" },
        exists: () => true,
        exec: async (file, args) => {
            calls.push([file, ...args]);
            if (answer instanceof Error) throw answer;
            return answer;
        },
    };
}
const line = (name: string) => `log noise\n${JSON.stringify(FIXTURES[name])}\n`;

test("the checked request is the only thing handed to the hub runner", async () => {
    const calls: string[][] = [];
    const result = await runTaskNow({ task: 677, host: "mac", dry_run: true, request_id: "abc-1" }, deps(line("eligible"), calls));
    assert.deepEqual(calls, [["python3", RUNNER, "677", "--host", "mac", "--request-id", "abc-1", "--dry-run"]]);
    assert.equal(result.outcome, "eligible");
    assert.deepEqual(result.run, { branch: "agents/task-t677", repo: "example/site" });
    const plain: string[][] = [];
    await runTaskNow({ task: 677 }, deps(line("started"), plain));
    assert.deepEqual(plain, [["python3", RUNNER, "677", "--host", "auto"]]);
});

test("a started run returns its references and next action", async () => {
    const result = await runTaskNow({ task: 677, request_id: "r1" }, deps(line("started")));
    assert.deepEqual([result.outcome, result.host, result.request_id, result.run.branch, result.dry_run],
        ["started", "mac", "r1", "agents/task-t677", false]);
    assert.ok(result.next_action);
});

test("duplicate requests return the first run and start nothing new", async () => {
    const again = await runTaskNow({ task: 677, request_id: "r1" }, deps(line("duplicate")));
    assert.deepEqual([again.outcome, again.duplicate, again.run.pr], ["opened", true, PR]);
    const reused = await runTaskNow({ task: 677, request_id: "r1" }, deps(line("duplicate_other_task")));
    assert.equal(reused.outcome, "invalid_request");
});

test("invalid hosts, tasks and ids are refused before anything runs", async () => {
    const calls: string[][] = [];
    for (const bad of [
        { task: 0 }, { task: -1 }, { task: 1.5 }, { task: "677" }, { task: "677; id" }, { task: 1e12 }, {},
        { task: 677, host: "fedora" }, { task: 677, host: "wsl" }, { task: 677, host: "mac; id" }, { task: 677, dry_run: "yes" },
        { task: 677, request_id: "a b" }, { task: 677, request_id: "$(id)" }, { task: 677, request_id: "" },
        { task: 677, command: "id" },
    ]) {
        await assert.rejects(runTaskNow(bad, deps(line("started"), calls)), RunTaskInputError, JSON.stringify(bad));
    }
    assert.deepEqual(calls, []);
    const missing = await runTaskNow({ task: 404 }, deps(line("invalid_task")));
    assert.deepEqual([missing.outcome, missing.blocker], ["invalid_task", "there is no task #404"]);
});

test("blockers from the runner are passed on as they are", async () => {
    const waiting = await runTaskNow({ task: 677 }, deps(line("waiting_prerequisites")));
    assert.deepEqual([waiting.outcome, waiting.waiting_on], ["waiting_prerequisites", [670, 664]]);
    // A list with a value that is not a task number is not passed on in part.
    const mixed = readAnswer(JSON.stringify({ task: 677, outcome: "waiting_prerequisites", blocker: "waiting on #670, #671", waiting_on: [670, "671"] }), 677);
    assert.deepEqual([mixed?.blocker, mixed?.waiting_on], ["waiting on #670, #671", undefined]);
    assert.equal((await runTaskNow({ task: 677 }, deps(line("runner_paused")))).outcome, "runner_paused");
    const quota = await runTaskNow({ task: 677 }, deps(line("daily_quota")));
    assert.deepEqual([quota.outcome, /limit is 6/.test(quota.blocker)], ["quota_exhausted", true]);
    const pr = await runTaskNow({ task: 677 }, deps(line("open_pr")));
    assert.deepEqual([pr.outcome, pr.run.pr], ["waiting_pr", PR]);
    const host = await runTaskNow({ task: 677, host: "mac" }, deps(line("host_unavailable")));
    assert.deepEqual([host.outcome, host.host, host.requested_host], ["host_unavailable", "wsl", "mac"]);
});

test("an unready hub interface is unavailable, with no other way tried", async () => {
    const calls: string[][] = [];
    const exec = deps("", calls).exec;
    const unset = await runTaskNow({ task: 677 }, { env: {}, exists: () => true, exec });
    assert.deepEqual([unset.outcome, unset.task, unset.host], ["unavailable", 677, null]);
    const gone = await runTaskNow({ task: 677 }, { env: { SOLO_AGENT_TASK_RUNNER: RUNNER }, exists: () => false, exec });
    assert.equal(gone.outcome, "unavailable");
    const relative = await runTaskNow({ task: 677 }, { env: { SOLO_AGENT_TASK_RUNNER: "agent_task_now.py" }, exists: () => true, exec });
    assert.equal(relative.outcome, "unavailable");
    assert.deepEqual(calls, []);
    for (const answer of [new Error("timeout"), "", "Traceback (most recent call last)", "{not json",
        JSON.stringify({ ...FIXTURES.started, task: 675 }),  // an answer about another task
        JSON.stringify({ ...FIXTURES.started, outcome: "ran loops.run_now instead" }), "[1]"]) {
        const result = await runTaskNow({ task: 677 }, deps(answer, calls));
        assert.equal(result.outcome, "unavailable", String(answer));
        // the runner was called, so a worker may be running: never "nothing was started", never a blind retry
        assert.match(result.blocker, /not known whether a run was started/, String(answer));
        assert.doesNotMatch(result.next_action, /nothing was started/, String(answer));
    }
    assert.match(unset.next_action, /nothing was started/);  // never called: this one is certain
    const lost = await runTaskNow({ task: 677, request_id: "r9" }, deps(new Error("timeout")));
    // the id may never have been recorded, so the same request again is not the advice: the read-only status is
    assert.match(lost.next_action, /do not send this request again: ask with status true and the same request_id \(r9\)/);
    assert.equal(calls.length, 7);  // one call each: never a second command after a failure
    const ignored = await runTaskNow({ task: 677, dry_run: true }, deps(line("started")));
    assert.equal(ignored.outcome, "unavailable");  // a dry run answered as a real start is not reported as fine
    // the runner may ignore dry_run, so another dry run is never the advice: the task's own state is
    assert.match(ignored.next_action, /not even as a dry run/);
    assert.doesNotMatch(ignored.next_action, /dry_run true/);
    // an answer that echoes dry_run true but names a real run contradicts itself: not reported as fine either
    for (const outcome of ["started", "opened", "failed"]) {
        const mixed = await runTaskNow({ task: 677, dry_run: true }, deps(JSON.stringify({ ...FIXTURES.started, outcome, dry_run: true })));
        assert.deepEqual([mixed.outcome, /not known whether a run was started/.test(mixed.blocker)], ["unavailable", true], outcome);
    }
});

test("status only reads what is on record for a request id and never starts a run", async () => {
    const calls: string[][] = [];
    const unknown = { ...base, task: 677, outcome: "unknown_request", blocker: "this machine has no request with this id", request_id: "r9", next_action: "" };
    const none = await runTaskNow({ task: 677, request_id: "r9", status: true }, deps(JSON.stringify(unknown), calls));
    assert.deepEqual(calls, [["python3", RUNNER, "677", "--host", "auto", "--request-id", "r9", "--status"]]);
    assert.equal(none.outcome, "unknown_request");
    const found = await runTaskNow({ task: 677, request_id: "r1", status: true }, deps(JSON.stringify({ ...FIXTURES.started, duplicate: true })));
    assert.deepEqual([found.outcome, found.duplicate], ["started", true]);
    // a status question is about one id, and is never a dry run or a start
    for (const bad of [{ task: 677, status: true }, { task: 677, status: true, request_id: "r9", dry_run: true }, { task: 677, status: "yes", request_id: "r9" }]) {
        await assert.rejects(runTaskNow(bad, deps(line("started"), calls)), RunTaskInputError, JSON.stringify(bad));
    }
    assert.equal(calls.length, 1);
    // a lost status answer started nothing; a status answer to a request that was not a status question is not passed on
    const lost = await runTaskNow({ task: 677, request_id: "r9", status: true }, deps(new Error("timeout")));
    assert.deepEqual([lost.outcome, /started nothing/.test(lost.next_action)], ["unavailable", true]);
    assert.equal((await runTaskNow({ task: 677, request_id: "r9" }, deps(JSON.stringify(unknown)))).outcome, "unavailable");
    // a status answer about another request id, or with none, is not this request's state
    for (const other of [{ ...FIXTURES.started, request_id: "r2" }, { ...FIXTURES.started, request_id: undefined }]) {
        const wrong = await runTaskNow({ task: 677, request_id: "r9", status: true }, deps(JSON.stringify(other)));
        assert.deepEqual([wrong.outcome, /another request id/.test(wrong.blocker)], ["unavailable", true]);
    }
});

test("only known fields of the answer are passed on", () => {
    const answer = readAnswer(JSON.stringify({ ...FIXTURES.started, token: "x", via: "mac", run: { branch: "b", secret: "y", pr: 5, request_id: "r1" } }), 677)!;
    assert.deepEqual(Object.keys(answer).sort(),
        ["blocker", "dry_run", "host", "next_action", "outcome", "request_id", "requested_host", "run", "task"]);
    assert.deepEqual(answer.run, { branch: "b" });
});

// -- through the MCP server ----------------------------------------------------------------------

async function connect(toolDeps: RunTaskDeps, elicit?: (message: string) => boolean) {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerTaskRunTools({ server }, toolDeps);
    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: elicit ? { elicitation: {} } : {} });
    if (elicit) {
        client.setRequestHandler(ElicitRequestSchema, async (request) =>
            ({ action: "accept", content: { confirm: elicit(request.params.message) } }));
    }
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
}

test("run_task_now is registered beside the other tools with a structured answer", async () => {
    const client = await connect(deps(line("eligible")));
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map((t) => t.name), ["run_task_now"]);
    assert.deepEqual(tools[0].inputSchema.required, ["task"]);
    const reply = await client.callTool({ name: "run_task_now", arguments: { task: 677, dry_run: true } });
    assert.equal(reply.isError, undefined);
    assert.equal((reply.structuredContent as { outcome: string }).outcome, "eligible");
    const bad = await client.callTool({ name: "run_task_now", arguments: { task: 677, host: "fedora" } });
    assert.equal(bad.isError, true);
    assert.equal(tools[0].annotations?.idempotentHint, false);  // without a request_id each call is a new request
});

test("an unknown field is refused, not dropped: a misspelt dry run never starts a task", async () => {
    const calls: string[][] = [];
    const client = await connect(deps(line("started"), calls), () => true);
    for (const args of [{ task: 677, dryRun: true }, { task: 677, "dry-run": true }, { task: 677, command: "id" }]) {
        let failed = false;
        try {
            failed = (await client.callTool({ name: "run_task_now", arguments: args })).isError === true;
        } catch {
            failed = true;
        }
        assert.equal(failed, true, JSON.stringify(args));
    }
    assert.deepEqual(calls, []);
});

test("the owner is asked before a real start, and a no starts nothing", async () => {
    const calls: string[][] = [];
    const asked: string[] = [];
    const no = await connect(deps(line("started"), calls), (message) => (asked.push(message), false));
    const refused = await no.callTool({ name: "run_task_now", arguments: { task: 677 } });
    assert.equal(refused.isError, true);
    assert.deepEqual(calls, []);
    assert.match(asked[0], /task #677/);
    await no.callTool({ name: "run_task_now", arguments: { task: 677, dry_run: true } });
    assert.equal(asked.length, 1);  // a dry run is not asked about
    const yes = await connect(deps(line("started"), calls), () => true);
    const started = await yes.callTool({ name: "run_task_now", arguments: { task: 677, request_id: "r1" } });
    assert.equal((started.structuredContent as { outcome: string }).outcome, "started");
});

test("a client that cannot be asked never starts a run, unless the owner turned the question off", async () => {
    const before = process.env.EMPIRE_MCP_CONFIRM;
    try {
        for (const mode of [undefined, "ask", "require", "off"]) {
            if (mode === undefined) delete process.env.EMPIRE_MCP_CONFIRM;
            else process.env.EMPIRE_MCP_CONFIRM = mode;
            const calls: string[][] = [];
            const client = await connect(deps(line("started"), calls));
            const reply = await client.callTool({ name: "run_task_now", arguments: { task: 677 } });
            assert.equal(reply.isError === true, mode !== "off", String(mode));
            assert.equal(calls.length, mode === "off" ? 1 : 0, String(mode));
            // a status question only reads, so it is not asked about
            const status = await client.callTool({ name: "run_task_now", arguments: { task: 677, request_id: "r1", status: true } });
            assert.equal(status.isError, undefined, String(mode));
        }
    } finally {
        if (before === undefined) delete process.env.EMPIRE_MCP_CONFIRM;
        else process.env.EMPIRE_MCP_CONFIRM = before;
    }
});

// -- end to end with a real process ----------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), "task-run-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a real runner process is called without a shell and its answer read", async () => {
    const runner = join(dir, "agent_task_now.mjs");
    writeFileSync(runner, `const [task, ...rest] = process.argv.slice(2);
console.log("log line");
console.log(JSON.stringify({ task: Number(task), outcome: rest.includes("--dry-run") ? "eligible" : "started", blocker: "",
    requested_host: rest[rest.indexOf("--host") + 1], host: "mac", request_id: rest.includes("--request-id") ? rest[rest.indexOf("--request-id") + 1] : "made-here",
    run: { branch: "agents/task-t" + task }, next_action: "x", dry_run: rest.includes("--dry-run"), argv: rest }));
`);
    chmodSync(runner, 0o600);
    const env = { SOLO_AGENT_TASK_RUNNER: runner, PYTHON: process.execPath };  // node stands in for python3
    const dry = await runTaskNow({ task: 677, dry_run: true, request_id: "e2e-1" }, { env });
    assert.deepEqual([dry.outcome, dry.request_id, dry.run.branch, dry.dry_run], ["eligible", "e2e-1", "agents/task-t677", true]);
    const real = await runTaskNow({ task: 675, host: "mac" }, { env });
    assert.deepEqual([real.outcome, real.requested_host, real.request_id], ["started", "mac", "made-here"]);
    const broken = join(dir, "broken.mjs");
    writeFileSync(broken, "process.exit(3);\n");
    assert.equal((await runTaskNow({ task: 677 }, { env: { ...env, SOLO_AGENT_TASK_RUNNER: broken } })).outcome, "unavailable");
});
