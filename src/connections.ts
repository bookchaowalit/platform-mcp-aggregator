/**
 * Which services this server's own stores can be opened for on this machine, and which settings are missing (task #1564).
 *
 * Worked out from the environment, the client file and the token files only: no network call, so `configured` does not
 * say that a service answers. Only names of settings leave this file, never a value or an error text (some repeat a value).
 */
import { cellApiKey } from "./cell-store.js";
import { isMissingLedgerTokenError, LEDGER_TOKEN_KEY, LEDGER_URL_KEY, ledgerToken } from "./crm-ledger.js";
import {
    automationToken, automationTokenKey, CLIENT_KEYS, clientValue, isMissingTokenError, openTaskStore, READER_ID, validateApiUrl,
} from "./task-store.js";

/** The automation the tools of this server open their stores as. */
const AUTOMATION = "legacy-mcp";
const BACKEND_KEY = "SOLO_EMPIRE_TASKS_BACKEND";
const TASKS_KEY = "EMPIRE_TASKS_API";
/** Every cell with an address of its own: EMPIRE_ROLES_SKILLS_API is roles-skills. */
const CELLS = CLIENT_KEYS.filter((key) => ![BACKEND_KEY, TASKS_KEY, LEDGER_URL_KEY].includes(key))
    .map((key) => key.replace(/^EMPIRE_|_API$/g, "").toLowerCase().replace(/_/g, "-"));

type State = "ok" | "missing" | "unusable";
type Connection = {
    service: string;
    configured: boolean;
    /** Names of the settings that are not there. */
    missing: string[];
    /** Names of the settings that are there but refused (not https, a file others can read, ...). */
    unusable: string[];
};

/** `read` gives the setting, "" when it is not there, and throws when it is refused. */
function stateOf(read: () => string): State {
    try {
        return read().trim() ? "ok" : "missing";
    } catch (error) {
        return isMissingTokenError(error) || isMissingLedgerTokenError(error) ? "missing" : "unusable";
    }
}

function connection(service: string, settings: Record<string, State>): Connection {
    const names = (state: State) => Object.keys(settings).filter((name) => settings[name] === state);
    const missing = names("missing");
    const unusable = names("unusable");
    return { service, configured: missing.length + unusable.length === 0, missing, unusable };
}

export function listConnections(env: NodeJS.ProcessEnv = process.env): Connection[] {
    const address = (key: string) => stateOf(() => {
        const value = clientValue(key, env);
        return value && validateApiUrl(value, key);
    });
    const tokenKey = automationTokenKey(AUTOMATION);
    const token = stateOf(() => automationToken(AUTOMATION, env));

    const backend = stateOf(() => {
        const value = clientValue(BACKEND_KEY, env);
        if (value && value !== "api") throw new Error("not a backend");
        return value;
    });
    const tasksApi = address(TASKS_KEY);
    // The task reads also work with the read-only reader's token (see openReadTaskStore), at the address it is for.
    const reader = () => stateOf(() => {
        if (backend === "ok" && tasksApi === "ok") openTaskStore(READER_ID, { env });
        return automationToken(READER_ID, env);
    });
    const readToken = token === "missing" && reader() === "ok" ? "ok" : token;

    return [
        connection("tasks", { [BACKEND_KEY]: backend, [TASKS_KEY]: tasksApi, [tokenKey]: readToken }),
        ...CELLS.map((cell) => connection(cell, { [cellApiKey(cell)]: address(cellApiKey(cell)), [tokenKey]: token })),
        connection("crm-ledger", { [LEDGER_URL_KEY]: address(LEDGER_URL_KEY), [LEDGER_TOKEN_KEY]: stateOf(() => ledgerToken(env)) }),
    ];
}
