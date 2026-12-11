/**
 * Ask the person before a destructive tool acts (platform-cellkit SPEC-003, ported to the TS SDK).
 *
 * EMPIRE_MCP_CONFIRM: "ask" (default; a client without form elicitation acts as before), "require"
 * (refuse such a client), "off" (never ask). Any other value fails closed as "require". Only a
 * strict boolean `true` in an accepted form is a yes; decline, cancel, an unticked box, a
 * malformed reply or a broken channel all stop the tool before it acts.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export type ConfirmMode = "ask" | "require" | "off";

const SHOWN_LIMIT = 120;

/**
 * Quote a stored value for a question so it cannot fake another line, close its quotes early or
 * reorder what the person reads: `"` and `\\` are backslash-escaped; controls, format (bidi),
 * line/paragraph separators, non-space separators, private-use and unassigned code points become
 * \\uXXXX. A value longer than SHOWN_LIMIT is cut with an ellipsis.
 */
export function shown(text: string): string {
    const chars = [...text];
    const cut = chars.length > SHOWN_LIMIT ? chars.slice(0, SHOWN_LIMIT).join("") + "…" : text;
    const safe = cut.replace(/["\\]|[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/gu, (c) =>
        c === '"' || c === "\\" ? `\\${c}` : `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );
    return `"${safe}"`;
}

export function confirmMode(env: NodeJS.ProcessEnv = process.env): ConfirmMode {
    const value = (env.EMPIRE_MCP_CONFIRM ?? "").trim().toLowerCase();
    if (value === "" || value === "ask") return "ask";
    if (value === "off") return "off";
    return "require";
}

/** True when the client declared form elicitation (an empty elicitation object means form). */
export function canAsk(server: McpServer): boolean {
    const elicitation = server.server.getClientCapabilities()?.elicitation as
        | { form?: unknown; url?: unknown }
        | undefined;
    if (!elicitation) return false;
    return elicitation.form !== undefined || elicitation.url === undefined;
}

export type Decision = { ok: true } | { ok: false; reason: string };

export async function confirm(server: McpServer, message: string): Promise<Decision> {
    const mode = confirmMode();
    if (mode === "off") return { ok: true };
    if (!canAsk(server)) {
        return mode === "require" ? { ok: false, reason: "cancelled: confirmation unavailable" } : { ok: true };
    }
    return askPerson(server, message);
}

/**
 * Ask the person, whatever EMPIRE_MCP_CONFIRM says: for a step that records a human's yes (such as
 * approving a decision), an agent's own `confirm=true` is not enough. A client that cannot show a
 * form gets a refusal, never a silent yes.
 */
export async function askPerson(server: McpServer, message: string): Promise<Decision> {
    if (!canAsk(server)) return { ok: false, reason: "cancelled: confirmation unavailable" };
    try {
        const reply = await server.server.elicitInput({
            message,
            requestedSchema: {
                type: "object",
                properties: {
                    confirm: {
                        type: "boolean",
                        description: "Tick to go ahead. Leave it unticked, decline or cancel to stop.",
                    },
                },
                required: ["confirm"],
            },
        });
        if (reply.action === "accept" && reply.content?.confirm === true) return { ok: true };
    } catch {
        // A malformed reply or a broken channel is a "no": nothing has been changed yet.
    }
    return { ok: false, reason: "cancelled: not confirmed" };
}
