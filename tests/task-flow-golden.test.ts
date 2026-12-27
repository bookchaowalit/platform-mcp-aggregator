/**
 * Characterization (golden) test for task-flow's two big rule functions: `runObservations` and `buildStages`
 * (through `buildTaskFlow` too). The expected digests were recorded from the code BEFORE it was split into one
 * function per rule; the inputs are generated from a fixed seed, so any change of behaviour changes a digest.
 * Set GOLDEN_DUMP=<dir> to write every generated input and output as JSON lines for a diff.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { buildStages, buildTaskFlow, runObservations, SOURCES, type Decision, type Facts, type FlowTask, type SourceName, type SourceStatus } from "../src/task-flow.js";

function prng(seed: number) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
type Rand = () => number;
const pick = <T>(r: Rand, list: readonly T[]): T => list[Math.floor(r() * list.length)];
const PR = "https://github.com/example/site/pull/9";
const BASE = 1798165000;

// ---------- runObservations inputs ----------
const STATES = ["queued", "starting", "working", "waiting_ci", "waiting_review", "stale", "complete", "failed", "unknown", undefined, 5] as const;
const PHASES = ["", "starting", "working", "checking", "ended", undefined] as const;
const KINDS = ["fix", "targeted", undefined] as const;
const REMOTES: unknown[] = [undefined, null, {}, { session: "s-1" }, { session_id: "abc-1" }, { url: "https://claude.ai/code/x" }, { why: "headless run" }, { url: "http://bad.example/x" }, { session: "s-2", session_id: "id 2 bad" }, { why: 5 }];
const PRS: unknown[] = [null, undefined, "", PR, "http://x.example/pull/1", 7];
const OUTCOMES: unknown[] = ["pr_opened", "fix_pushed", "pr_described", "met_already", "result_saved", "cannot", "failed", null, undefined];
const TIMES: unknown[] = [undefined, null, 0, -1, "x", BASE + 10, BASE + 500, BASE + 9000];
const NOTES: unknown[] = ["", "a note", undefined, 3, "token=abc123def", "x".repeat(400)];
const PR_NOW_STATES: unknown[] = ["OPEN", "MERGED", "CLOSED", "DRAFT", undefined, 4];
const CIS: unknown[] = ["failing", "running", "passed", "none", "", "weird", undefined];
const REVIEWS: unknown[] = ["CHANGES_REQUESTED", "APPROVED", "REVIEW_REQUIRED", "", "weird", undefined, 3];
const STANDS: unknown[] = [undefined, null, { stage: "review", since: BASE + 20 }, { stage: "ci", since: BASE + 30 }, { stage: "checks_failed", since: BASE + 40 }, { stage: "other", since: BASE + 50 }, { stage: "review" }];

function prNow(r: Rand): unknown {
    if (r() < 0.2) return pick(r, [undefined, null, {}, [], "x"] as unknown[]);
    return {
        state: pick(r, PR_NOW_STATES), ci: pick(r, CIS), review: pick(r, REVIEWS), checked: pick(r, TIMES),
        failing: pick(r, [undefined, [], ["lint", "tests"], "tests", [1, "a"]] as unknown[]),
    };
}
function randomRun(r: Rand, over: Record<string, unknown> = {}): Record<string, unknown> {
    const run: Record<string, unknown> = {
        run_id: pick(r, ["run-1", "run-2", undefined, 4] as unknown[]), kind: pick(r, KINDS), state: pick(r, STATES), phase: pick(r, PHASES),
        remote: pick(r, REMOTES), pr: pick(r, PRS), outcome: pick(r, OUTCOMES), pr_now: prNow(r), ended: pick(r, TIMES),
        updated: pick(r, TIMES), last_activity: pick(r, TIMES), created: BASE, agent_done: pick(r, [undefined, true, false] as unknown[]),
        pr_stands: pick(r, STANDS), state_note: pick(r, NOTES), detail: pick(r, NOTES), task_number: 701,
    };
    return { ...run, ...over };
}
function* runCases(): Generator<Record<string, unknown>> {
    const r = prng(20261228);
    // every combination of the dimensions that pick a branch ...
    for (const state of STATES) for (const phase of PHASES) for (const kind of KINDS) for (const remote of [undefined, { session: "s" }, { why: "w" }])
        for (const pr of [null, PR]) for (const outcome of OUTCOMES) yield randomRun(r, { state, phase, kind, remote, pr, outcome });
    // ... and a long seeded walk through all of them
    for (let i = 0; i < 40000; i++) yield randomRun(r);
}

// ---------- buildStages inputs ----------
const OBSERVED: unknown[] = [undefined, "2026-12-22T09:00:00.000Z", "bad", 5];
const REASONS: unknown[] = [undefined, "", "because", 3];
const n = (r: Rand) => pick(r, [undefined, null, "2026-12-22T08:00:00.000Z", "nope"] as unknown[]);
function obsPart(r: Rand, build: () => unknown): unknown {
    return r() < 0.15 ? pick(r, [undefined, null, "x", []] as unknown[]) : build();
}
function randomObs(r: Rand): Record<string, unknown> {
    if (r() < 0.45) {
        const real = runObservations(randomRun(r), "2026-12-22T10:00:00.000Z");
        if (r() < 0.5) return real;
        // a realistic record with some parts dropped or spoiled
        for (const k of Object.keys(real)) if (r() < 0.15) delete real[k];
        if (r() < 0.3) real.document_saved = { observed_at: pick(r, OBSERVED) };
        if (r() < 0.5) real.prerequisites = prerequisites(r);
        return real;
    }
    const obs: Record<string, unknown> = {};
    const set = (key: string, build: () => unknown) => { const v = obsPart(r, build); if (v !== undefined) obs[key] = v; };
    set("prerequisites", () => prerequisites(r));
    set("loop_run", () => ({ outcome: pick(r, ["opened", "met_already", "started", "already_running", "failed", "stopped", "x", 3, undefined] as unknown[]), reason: pick(r, REASONS), observed_at: pick(r, OBSERVED), since: n(r), over_at: n(r), run_id: pick(r, ["run-1", undefined] as unknown[]) }));
    set("session", () => ({ state: pick(r, ["running", "ended", "failed", "stalled", "unknown", "x", 3, undefined] as unknown[]), reason: pick(r, REASONS), observed_at: pick(r, OBSERVED), session_id: pick(r, ["s-1", undefined] as unknown[]), url: pick(r, [undefined, "https://claude.ai/code/x", "http://no"] as unknown[]), last_activity: n(r), over_at: n(r) }));
    set("pr", () => ({ state: pick(r, ["open", "merged", "closed", "unknown", "x", 3, undefined] as unknown[]), url: pick(r, [PR, "http://no", undefined] as unknown[]), reason: pick(r, REASONS), observed_at: pick(r, OBSERVED), since: n(r) }));
    set("ci", () => ({ state: pick(r, ["passed", "pending", "failed", "none", "unknown", "x", undefined] as unknown[]), failing: pick(r, [undefined, [], ["lint"], ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"], "x", [1, "", "z"]] as unknown[]), reason: pick(r, REASONS), url: pick(r, [PR, undefined] as unknown[]), observed_at: pick(r, OBSERVED), since: n(r) }));
    set("review", () => ({ state: pick(r, ["passed", "pending", "findings", "unknown", "x", undefined] as unknown[]), reason: pick(r, REASONS), url: pick(r, [PR, undefined] as unknown[]), observed_at: pick(r, OBSERVED), since: n(r) }));
    set("fix", () => ({ state: pick(r, ["done", "running", "stopped", "failed", "unknown", "x", undefined] as unknown[]), cannot: pick(r, [true, false, undefined] as unknown[]), reason: pick(r, REASONS), observed_at: pick(r, OBSERVED), since: n(r), over_at: n(r), run_id: "fix-1" }));
    if (r() < 0.12) obs.document_saved = pick(r, [{ observed_at: pick(r, OBSERVED) }, {}, null] as unknown[]);
    return obs;
}
function prerequisites(r: Rand): unknown {
    return pick(r, [
        { waiting_on: [], observed_at: pick(r, OBSERVED) }, { waiting_on: [3], observed_at: pick(r, OBSERVED) }, { waiting_on: [3, 4, 5] },
        { waiting_on: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }, { waiting_on: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], more: true }, { waiting_on: [], more: true },
        { waiting_on: [5], more: true }, { waiting_on: "x" }, { waiting_on: [1, "a"] }, { waiting_on: [0, 3] }, { waiting_on: [999999999] }, {}, "x", { waiting_on: [2], observed_at: "bad" },
    ] as unknown[]);
}
const TASKS: Array<FlowTask | undefined> = [
    undefined,
    { id: 701, title: "task", status: "todo", tags: ["agent:claude"], updated_at: null },
    { id: 701, title: "task", status: "done", tags: [], updated_at: "2026-12-22T07:00:00.000Z" },
    { id: 701, title: "task", status: "done", tags: [], updated_at: null },
    { id: 701, title: "task", status: "cancelled", tags: [], updated_at: null },
    { id: 701, title: "task", status: "blocked", tags: [], updated_at: null },
    { id: 701, title: "task", status: "blocked", tags: [], updated_at: null, blocked_reasons: ["needs a key", "waits on legal"] },
    { id: 701, title: "task", status: "blocked", tags: [], updated_at: null, blocked_reasons: [] },
    { id: 701, title: "task", status: "in_progress", tags: [], updated_at: null },
];
function randomSources(r: Rand): Record<SourceName, SourceStatus> {
    const out = {} as Record<SourceName, SourceStatus>;
    const allOn = r() < 0.5;
    for (const s of SOURCES) {
        const available = allOn ? r() < 0.95 : r() < 0.5;
        out[s] = { available, observed_at: r() < 0.7 ? "2026-12-22T09:30:00.000Z" : null, reason: available ? "" : pick(r, ["not set up", "unreadable"]) };
    }
    return out;
}
function randomDecision(r: Rand): Decision | undefined {
    return pick(r, [undefined, undefined, { question: "ok?", state: "open", since: "2026-12-22T06:00:00.000Z" }, { question: "", state: "open", since: null },
        { question: "done?", state: "answered", since: "2026-12-22T06:00:00.000Z" }, { question: "later?", state: "answered", since: "2026-12-22T09:59:00.000Z" }, { question: "x", state: "answered", since: null }] as Array<Decision | undefined>);
}
const statusOfs: Array<((n: number) => string | undefined) | undefined> = [undefined, (k) => (k % 2 ? "todo" : undefined), () => "done"];

type Case = { task?: FlowTask; obs?: Record<string, unknown>; sources: Record<SourceName, SourceStatus>; statusOf?: (n: number) => string | undefined; decision?: Decision; page: string };
function* stageCases(): Generator<Case> {
    const r = prng(77);
    for (let i = 0; i < 60000; i++) {
        yield {
            task: pick(r, TASKS), obs: r() < 0.05 ? undefined : randomObs(r), sources: randomSources(r), statusOf: pick(r, statusOfs),
            decision: randomDecision(r), page: pick(r, ["", PR, "http://no"]),
        };
    }
}

function digest(lines: Iterable<string>, dump?: string): { sha: string; count: number } {
    const hash = createHash("sha256");
    const all: string[] = [];
    let count = 0;
    for (const line of lines) {
        hash.update(line);
        hash.update("\n");
        count++;
        if (dump) all.push(line);
    }
    if (dump) writeFileSync(dump, all.join("\n"));
    return { sha: hash.digest("hex"), count };
}
const dumpDir = process.env.GOLDEN_DUMP;

// Recorded from the code before it was split (see the file header).
const EXPECTED = {
    runObservations: { count: 50692, sha: "b8d631a0a7079d6b42e112983dffff8af94a72c12b833b3cbc2b247f93a547ce" },
    buildStages: { count: 60000, sha: "9805254ed95aff1a82be8618f5a08cbdd2b022bc614a6adda8fe890da3795f18" },
    buildTaskFlow: { count: 20000, sha: "9e3f0b3b8ea4c2e1eae8e6ff9054a1a8a7b641daea18601823dea3d1e56844e6" },
};

test("golden: runObservations keeps its output for generated run records", () => {
    const got = digest((function* () {
        for (const run of runCases()) yield JSON.stringify(runObservations(run, "2026-12-22T10:00:00.000Z"));
    })(), dumpDir && `${dumpDir}/runObservations.jsonl`);
    assert.deepEqual(got, EXPECTED.runObservations);
});

test("golden: buildStages keeps its output for generated observations", () => {
    const got = digest((function* () {
        for (const c of stageCases()) yield JSON.stringify(buildStages(c.task, c.obs, c.sources, c.statusOf, c.decision, c.page));
    })(), dumpDir && `${dumpDir}/buildStages.jsonl`);
    assert.deepEqual(got, EXPECTED.buildStages);
});

test("golden: buildTaskFlow keeps its output for generated observations", () => {
    const got = digest((function* () {
        let i = 0;
        for (const c of stageCases()) {
            if (i++ % 3) continue;
            const facts: Facts | undefined = i % 2 ? { decisions: new Map(c.decision ? [[701, c.decision]] : []), page: c.page, retries: new Map([[701, "2026-12-22T11:00:00.000Z"]]) } : undefined;
            yield JSON.stringify(buildTaskFlow(701, c.task, c.obs, c.sources, c.statusOf, facts));
        }
    })(), dumpDir && `${dumpDir}/buildTaskFlow.jsonl`);
    assert.deepEqual(got, EXPECTED.buildTaskFlow);
});
