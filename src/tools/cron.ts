import { resolve } from "path";
import type { ToolContext } from "../tool-context.js";
import { listConnections } from "../connections.js";

export function registerCronTools({
    server,
    runPyScript,
    scriptsDir: SCRIPTS_DIR,
}: Pick<ToolContext, "server" | "runPyScript" | "scriptsDir">): void {

    server.tool(
        "system_health",
        "Get overall system health — combines system status, cron health, data freshness, and alerts; `connections` says which services this server is configured for and names the settings that are missing",
        {},
        async () => {
            const connections = listConnections();
            const reply = (health: object) => ({
                content: [{ type: "text" as const, text: JSON.stringify({ ...health, connections }, null, 2) }],
            });
            try {
                const result = await runPyScript(resolve(SCRIPTS_DIR, "utils", "system_health.py"));
                return reply(result && typeof result === "object" && !Array.isArray(result) ? result : { health: result });
            } catch (error) {
                // Still an error, but the connections do not depend on the script.
                return { ...reply({ error: (error as Error).message }), isError: true };
            }
        },
    );

}
