---
title: Task flow read model (get_task_flow)
status: current
tags: [mcp, agent-tasks]
updated: 2026-12-22
---

# Task flow read model

`get_task_flow` answers, for each of the owner's agent tasks, where it stands and what blocks it. It is one
read-only tool on this local stdio server (the owner's own machine and clients); it starts, retries and changes
nothing, and there is no separate service. The owner dashboard (#666) can show the same JSON: the contract below
is `solo-empire.task-flow.v1` and fields are only added under that name, never renamed or given a new meaning.

Code: `src/task-flow.ts` (model), `src/tools/task-flow.ts` (tool), `tests/task-flow.test.ts` (fixtures per case).

## Where the data comes from

| Source | Read from | Gives |
|---|---|---|
| `tasks` | the Tasks API, as `list_tasks` does | task status, title, the `agent:*` tag |
| `prerequisites`, `loop_runs`, `sessions`, `pull_requests`, `ci`, `reviews`, `fixes`, `decisions` | the hub's observations named by `SOLO_AGENT_TASK_FLOW` | everything about the run |

`SOLO_AGENT_TASK_FLOW` is an absolute path. A `.json` file is read as it is (a snapshot or a fixture); any other
file is run as `python3 <file> --json` (30 s limit, no shell, no other argument) and must print the same JSON.
This repository does not ship that reader and does not collect loop, session, pull request or CI data itself.
Until the hub writes the observations, those sources are reported `available: false` and their stages are
`unknown`; the task status still comes from the Tasks API. Each source is separate, so a partial file gives a
partial answer.

### Observations (`solo-empire.task-flow-observations.v1`)

```json
{
  "schema": "solo-empire.task-flow-observations.v1",
  "observed_at": "2026-12-22T09:55:00Z",
  "sources": { "ci": { "available": true, "observed_at": "..." }, "sessions": { "available": false, "reason": "..." } },
  "tasks": [{
    "task": 677,
    "prerequisites": { "waiting_on": [670], "since": "..." },
    "loop_run": { "run_id": "...", "outcome": "opened", "reason": "", "at": "...", "since": "...", "next_retry": "...", "log": "..." },
    "session": { "session_id": "...", "state": "running", "last_activity": "...", "waiting_since": "...", "reason": "", "url": "..." },
    "pr": { "url": "https://github.com/...", "state": "open", "merged_at": "..." },
    "ci": { "state": "pending", "since": "...", "failing": ["test"], "url": "..." },
    "review": { "state": "hold", "reason": "...", "since": "...", "url": "..." },
    "fix": { "state": "waiting", "attempts": 1, "max": 2, "next_retry": "...", "reason": "", "log": "..." },
    "decision": { "id": 41, "state": "waiting", "title": "...", "since": "...", "url": "..." }
  }]
}
```

Values read: `loop_run.outcome` started, opened, failed, skipped, no_change, quota_exhausted, host_unavailable,
runner_paused, blocked, waiting_prerequisites; `session.state` running, waiting, stalled, ended, failed; `pr.state`
open, merged, closed; `ci.state` pending, passed, failed; `review.state` pending, passed, hold, findings;
`fix.state` running, waiting, failed, done; `decision.state` waiting, approved, rejected. Any other value makes
that stage `unknown`. A source missing from `sources`, or not `available: true`, is unavailable, and a record
beside an unavailable source is ignored. A `prerequisites` record without a valid `waiting_on` list (at most 20
task numbers) is `unknown`. A file with more than 2000 tasks is not read at all: every observed source is then
unavailable. A task asked for by number that is neither tagged `agent:*` nor observed is answered but not counted
in `summary`.

## Query

All fields optional; unknown fields are refused.

| Field | Meaning |
|---|---|
| `task` | one task number; the row then carries `stages` |
| `state`, `stage` | only tasks in that state / whose deciding stage is that one |
| `waiting_on_owner` | only tasks where the owner must (true) or need not (false) act next |
| `run_id`, `session_id`, `pr` | the task of that loop run, agent session or pull request URL |
| `limit` (1-100, default 25), `offset` | paging; rows are ordered by task number, newest first |

## Answer

`schema`, `generated_at`, `sources` (per source: `available`, `observed_at`, `reason`), `summary` (`tasks`,
`by_state`, `waiting_on_owner`: counted over every task, whatever the filters), `matched`, `offset`, `truncated`
and `tasks`. The tasks are those tagged `agent:*` that are not archived, plus every task the observations name.

Each task row:

| Field | Meaning |
|---|---|
| `task`, `title`, `task_status` | from the Tasks API; `task_status` null when it was not read or has no such task |
| `state` | not_started, ready, running, waiting, failed, skipped, complete, unknown |
| `stage` | the stage that decides `state`; null when complete |
| `blocker`, `blocker_source` | the exact blocker as observed and the source it came from |
| `actor` | who or what must act next |
| `waiting_since`, `last_observed`, `next_retry` | ISO times, null when not observed; nothing is computed from the clock |
| `milestones` | `completed` of `total` stages that apply, and how many of them are `unknown` |
| `run_id`, `session_id`, `pr` | the correlation keys, null when not observed |
| `stages` | only with `task`: every stage with `state`, `applicable`, `source`, `blocker`, `actor`, times and `evidence` (`label`, `ref`) |

Stages, in order: `prerequisites`, `start` (the loop took the task), `session`, `pull_request`, `ci`, `review`,
`fix`, `owner_decision`, `merge`, `done`. `fix` and `owner_decision` apply, and count as milestones, only when
such a record exists.

Rules:

- `complete` only when the task's own status is `done`. A loop run that exited cleanly without doing the task
  (`skipped`, `no_change`) is `skipped` at `start`; a merged pull request with the task not marked done is
  `waiting` at `done`.
- Otherwise the furthest stage that is running, waiting or failed decides the state (a CI or review failure no
  longer does once the fix job is `done`); with none, the first `unknown` stage, then `ready`, then `skipped`,
  then `not_started`.
- `ready` only when prerequisites are observed met, the loop source was read and has no run, and the task is `todo`.
- A stage without an observation is `not_started` when its source was read and `unknown` (blocker `no data: ...`)
  when it was not. Progress is never estimated.
- Text from upstream is cut to 300 characters, control characters and key-like values are removed; a link is kept
  only when it is `https` without credentials (its query string is dropped); other evidence is a short plain
  reference such as a log name.
