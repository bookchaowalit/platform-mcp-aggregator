import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getOpenBotTasks, openBotTasksInputSchema, type OpenBotDeps } from "../openbot-tasks.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerOpenBotTaskTools({ server }: { server: McpServer }, deps: OpenBotDeps = {}): void {
    server.registerTool("get_openbot_tasks", {
        title: "OpenBot task status",
        description: "State of the task messages the owner's own OpenBot connection sent, newest first (read only; starts, "
            + "stops and sends nothing). Each row: receipt, agent, state (queued, starting, running, waiting_for_person, "
            + "completed, failed, interrupted, cancelled, unknown), created_at, elapsed_seconds, overdue, last_observed, "
            + "blocker and the Empire task numbers its text mentions (look those up with get_task_flow). With a receipt: also "
            + "its answer and output files. OpenBot gives no heartbeat, finish time or error text: fields named in `unknown` "
            + "were not given, so report them as unknown, never as healthy. overdue only means old, not proven stuck. An empty "
            + "list is no proof that OpenBot is idle: work started in OpenBot itself is not visible here. Check source.available first.",
        inputSchema: openBotTasksInputSchema,
        annotations: READ_ONLY,
    }, async (input) => {
        try {
            const result = await getOpenBotTasks(input, deps);
            return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch {
            return { isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error: "get_openbot_tasks failed" }) }] };
        }
    });
}
