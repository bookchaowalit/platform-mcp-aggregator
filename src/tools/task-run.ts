import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { confirm } from "../confirm.js";
import { RunTaskInputError, runTaskNow, runTaskNowInputSchema, type RunTaskDeps } from "../task-run.js";

export function registerTaskRunTools({ server }: { server: McpServer }, deps: RunTaskDeps = {}): void {
    server.registerTool("run_task_now", {
        title: "Run one agent task now",
        description: "Start one of the owner's agent tasks now, by its task number, instead of waiting for the "
            + "scheduled loop. The task must be todo and tagged agent:claude; every limit, dependency and pause of the "
            + "loop still applies and no other task is ever started. dry_run true only says whether it would start. "
            + "The answer has outcome (eligible, started, already_running, already_completed, waiting_prerequisites, "
            + "waiting_pr, quota_exhausted, host_unavailable, runner_paused, invalid_task, blocked, unavailable), "
            + "blocker, host, request_id, run and next_action. Send the same request_id again to see how a started "
            + "run ended. Without a request_id every call is a new request; when unavailable says it is not known "
            + "whether a run was started, do not simply send it again.",
        inputSchema: runTaskNowInputSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async (input, extra) => {
        const refuse = (error: string) => ({ isError: true, content: [{ type: "text" as const, text: JSON.stringify({ error }) }] });
        try {
            if (!input.dry_run) {
                // Starting a run spends agent time: the person is asked the way this server asks before other
                // consequential steps (EMPIRE_MCP_CONFIRM); a dry run changes nothing and is not asked about.
                const decision = await confirm(server, `Start agent task #${input.task} now on host ${input.host}?`);
                if (!decision.ok) return refuse(decision.reason);
                if (extra.signal.aborted) return refuse("cancelled: request aborted");
            }
            const result = await runTaskNow(input, deps);
            return { content: [{ type: "text" as const, text: JSON.stringify(result) }], structuredContent: result as Record<string, unknown> };
        } catch (error) {
            return refuse(error instanceof RunTaskInputError ? error.message : "run_task_now failed");
        }
    });
}
