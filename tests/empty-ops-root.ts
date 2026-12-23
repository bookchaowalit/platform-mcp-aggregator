// Import this first: src/task-store.ts looks for token files under the ops checkout, which it finds once, on load.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "ops-"));
process.env.SOLO_OPS_ROOT = root;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
