import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getTaskFlow, taskFlowInputSchema, type FlowDeps } from "../task-flow.js";
import { openReadTaskStore } from "../task-store.js";

/** The same credential choice as list_tasks and get_tasks: the automation token, else the read-only reader. */
const READ_AS = "legacy-mcp";
const READ_CHANNEL = "mcp";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerTaskFlowTools({ server }: { server: McpServer }, deps: FlowDeps = {}): void {
    server.registerTool("get_task_flow", {
        title: "Agent task flow status",
        description: "Where each of the owner's agent tasks stands and what blocks it (read only; starts and changes nothing). "
            + "Without a task: a summary of all tasks (counts by state, the tasks waiting on the owner) and one row per task, "
            + "filtered by state, stage, waiting_on_owner, run_id, session_id or pr, paged with limit and offset. With a task "
            + "number: also every stage (prerequisites, start, session, pull_request, ci, review, fix, owner_decision, merge, "
            + "done) with its state (not_started, running, waiting, failed, skipped, complete, unknown), exact blocker "
            + "and its source, who must act, waiting_since, last_observed and evidence; next_retry is the earliest "
            + "time the queue may try a failed task again, null when it will not or that is not known. waiting_on_owner_decision is "
            + "true only for a task with an open question the owner can answer now; the other tasks waiting on the owner have none "
            + "yet, so read their blocker for the reason. milestones counts "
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
                        more: item.dependencies_truncated === true, archived: !!item.task?.archived_at,
                        // The task record the lookup carries: its status, title and tags answer when the list does not hold it.
                        task: item.task ? { id: item.number, title: item.task.title, status: item.task.status, tags: item.task.tags, updated_at: item.task.updated_at } : undefined,
                    })),
                ...deps,
            });
            return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch {
            return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: "get_task_flow failed" }) }] };
        }
    });
}
