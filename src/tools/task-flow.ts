import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getTaskFlow, taskFlowInputSchema, type FlowDeps } from "../task-flow.js";
import { runTaskNow } from "../task-run.js";
import { openReadTaskStore } from "../task-store.js";

/** The same credential choice as list_tasks and get_tasks: the automation token, else the read-only reader. */
const READ_AS = "legacy-mcp";
const READ_CHANNEL = "mcp";

/** A status question does not wait as long as a start: a slower dry run leaves those sources unknown. */
const ASK_RUNNER_TIMEOUT_MS = 45_000;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerTaskFlowTools({ server }: { server: McpServer }, deps: FlowDeps = {}): void {
    server.registerTool("get_task_flow", {
        title: "Agent task flow status",
        description: "Where each of the owner's agent tasks stands and what blocks it (read only; starts and changes nothing). "
            + "Without a task: a summary of all tasks (counts by state, the tasks waiting on the owner) and one row per task, "
            + "filtered by state, stage, waiting_on_owner, run_id, session_id or pr, paged with limit and offset. With a task "
            + "number: also every stage (prerequisites, start, session, pull_request, ci, review, fix, owner_decision, merge, "
            + "done) with its state (not_started, ready, running, waiting, failed, skipped, complete, unknown), exact blocker "
            + "and its source, who must act, waiting_since, last_observed, earlier_run and evidence; next_retry is null when "
            + "no source gives one. milestones counts "
            + "completed stages of those that apply. unknown means the data was not available (see sources): report it as "
            + "unknown, never as progress. A loop run that exited cleanly is not a finished task; only state complete is.",
        inputSchema: taskFlowInputSchema,
        annotations: READ_ONLY,
    }, async (input) => {
        try {
            const result = await getTaskFlow(input, {
                listTasks: () => openReadTaskStore(READ_AS, { channel: READ_CHANNEL }).list({ include_archived: false }),
                lookupTasks: async (numbers) => (await openReadTaskStore(READ_AS, { channel: READ_CHANNEL }).lookup(numbers)).items
                    .map((item) => ({
                        number: item.number, found: item.outcome === "found",
                        blocked_by: item.blocked_by, blocked_reasons: item.blocked_reasons,
                    })),
                // A dry run: the runner checks and answers, it starts and records nothing.
                askRunner: (task) => runTaskNow({ task, dry_run: true }, { timeoutMs: ASK_RUNNER_TIMEOUT_MS }),
                ...deps,
            });
            return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch {
            return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: "get_task_flow failed" }) }] };
        }
    });
}
