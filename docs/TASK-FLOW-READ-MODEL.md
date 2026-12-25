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
| `prerequisites`, `loop_runs`, `sessions`, `pull_requests`, `ci`, `reviews`, `fixes`, `decisions` | the hub's observations named by `SOLO_AGENT_TASK_FLOW` | everything the snapshot reports as read |
| `loop_runs`, `sessions`, `pull_requests`, `ci`, `reviews`, `fixes` | the hub's run records named by `SOLO_AGENT_RUN_RECORDS` (`run_records.py list --json --days 7`, schema `solo-empire.agent-run.v1`) | the newest run of each task, read only as far as its own fields say (see the run records paragraph below) |
| `prerequisites`, `loop_runs`, `pull_requests` of one task asked for by number, where the observations did not give them (or give no loop record for it) | the hub's targeted runner named by `SOLO_AGENT_TASK_RUNNER` (the reader `run_task_now` uses), asked as a dry run | whether the task would start and, if not, why |

### The runner's dry run (one task)

With `task` in the query, and only for the three sources above that the observations did not give, the server asks
`agent_task_now.py <task> --host auto --dry-run` (45 s limit). A dry run starts and records nothing. Its answer is
read as follows, and a source it fills carries `only_task` in `sources`: it was read for that task, not for the others.

| Runner outcome | Read as |
|---|---|
| `eligible` | prerequisites met; the loop has no run for the task (`ready` when the task is `todo`) |
| `waiting_prerequisites` | `prerequisites` waiting on the tasks it names; without names, `start` waiting with the runner's blocker |
| `quota_exhausted`, `host_unavailable`, `runner_paused` | `start` waiting with the runner's blocker |
| `blocked` without a pull request link | `start` waiting with the runner's blocker |
| `blocked` with a pull request link | `start` waiting with the runner's blocker; the link is kept, and `pull_request` is unknown (closed only when a source says CLOSED) |
| `already_running` | `start` running (the run is already going; not a completed start) |
| `waiting_pr` | `start` waiting with the runner's blocker; the pull request open (its link is kept) |
| `already_completed` with a pull request link | `start` complete, the pull request merged |
| anything else, no answer, or the runner not set up | nothing: the sources stay unavailable |

A `quota_exhausted` whose blocker says the task was tried twice without a pull request is not a wait that resets by
itself: `start` waits for the owner (the task's two tries are used up). A daily limit still resets by itself.

The summary rows of the other tasks are not asked about: without the observations their run stages stay `unknown`.
`sessions`, `ci`, `reviews`, `fixes` and `decisions` come from the observations only.

`SOLO_AGENT_RUN_RECORDS` is an absolute path to `run_records.py` (run as `python3 <file> list --json --days 7`, 30 s limit,
no shell) or to a `.json` copy of its output. Only records with the run schema are read. Per task, the newest run is one
unit: its `task_number`, or for a fix run the branch `agents/task-t<number>` when that is empty. The unit says only what
its own fields say:

- start: `queued`, or `starting`/`working`/`stale` with a `phase` of `starting` or `working` = running (a job still working);
  other `starting`/`working`/`stale` = started; `waiting_ci`, `waiting_review` = opened; `complete` = opened; `failed` = failed;
  any other state = unknown.
- session: only with a native link or id (any of `remote.session`, `remote.session_id`, `remote.url`; the identifier shown is
  `session_id`, else `session`). Otherwise unknown, with the record's
  `remote.why` as the blocker (queued jobs and headless runs). Running = `phase` `starting` or `working`; finished = `phase`
  `checking` or `ended`, or `ended` set; `stale` = stalled; `failed` = failed; an unknown state = unknown.
- pull request: `pr_now.state` (OPEN, MERGED, CLOSED) when GitHub was asked; without it, `waiting_*` = open and `complete` =
  merged; otherwise unknown. Only an explicit CLOSED is closed. A MERGED pull request of a run the hub does not call `complete`
  is unknown, with the hub's `state_note` as the blocker, and so is its merge.
- CI: `pr_now.ci` while the pull request is open; without `pr_now`, a `waiting_ci` run is a pending CI with the hub's
  `state_note` and the pull request link.
- review: `pr_now.review`: `CHANGES_REQUESTED` = failed, `APPROVED` = complete, `REVIEW_REQUIRED` = waiting, anything else
  or absent = unknown. Without `pr_now`, a `waiting_review` run is a pending review with the hub's `state_note`. The pull
  request's link is the evidence.
- fix (fix runs): running, done (waiting or complete), failed, or unknown.

One source per task gives the run stages (start, session, pull request, CI, review, fix): the newer of its newest run record
and its snapshot entry. An entry's time is its own `observed_at`, else the latest time of its run records, else its source's,
else the snapshot's own; with no time at all the run record wins. The run stages are never merged across the two. A merged
pull request is not overruled by a failed or pending CI or review of the same source. Prerequisites and owner decisions always
come from the snapshot, when it read them.

Availability is per task. A task with a run unit reads its run sources from that unit only: a source the unit does not
say is unknown for that task, never `not_started`. A task without a run unit keeps the snapshot's status, as without the
run records. The run records cover the last 7 days and only this host (no `--all-hosts`), so an older run or another
machine's run is not seen: the task then keeps the snapshot's status.

`SOLO_AGENT_TASK_FLOW` is an absolute path. A `.json` file is read as it is (a snapshot or a fixture); any other
file is run as `python3 <file> --json` (30 s limit, no shell, no other argument) and must print the same JSON.
This repository does not ship that reader and does not collect loop, session, pull request or CI data itself.
Until the hub writes the observations, those sources are reported `available: false` and their stages are
`unknown`, except what the runner's dry run gives for one task (below); the task status still comes from the
Tasks API. Each source is separate, so a partial file gives a
partial answer.

### Owner queue

`waiting_on_owner` is true when any open stage (waiting, failed or running) carries the owner's action: that stage is the one shown
as deciding, and it wins over a failed CI or review. A failed CI or review decides only when no such stage exists.

`waiting_on_owner` is set only where a stage is made with the owner as its actor (a waiting hold, a waiting session, a rejected
or failed decision, a runner pause or a blocked task, a fix job that failed, a closed pull request). A skipped task for the loop to
retry, a failed loop run, a failed CI or review that a fix job can handle, and a stalled session are not in the queue. The
owner's name in the `actor` text does not decide it.

### The Tasks API's dependencies

With `lookupTasks` (the same lookup as `get_tasks`, batches of at most 100 numbers), each task's `blocked_by` (the
unfinished tasks it waits for) gives its `prerequisites` where the observations give none; a task the observations
name keeps its own record. A task marked blocked shows the Tasks API's blocker reasons. When this lookup is read,
the `prerequisites` source is available for that task (`sources` shows no `only_task`). A task the Tasks API does not know,
or could not be asked about, has no dependency answer: its prerequisites stay `unknown`, even when the snapshot has a record
of them from a source that was not read. A lookup that fails leaves the task as the observations gave it.

The hub's agent run records (`run_records.py`) are not read here: their outcomes and one record per attempt need a
mapping that the hub should write as the observations below.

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

`schema`, `generated_at`, `sources` (per source: `available`, `observed_at`, `reason`, and `only_task` when it
was read for the asked task only), `summary` (`tasks`,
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
- Otherwise the furthest stage that is running, waiting or failed decides the state. A CI or review failure
  decides, even over a later waiting review, until its own source reports another state. A fix job that is `running` or `waiting` is the remedy in progress and decides until it is `done`; a `done` fix job does not clear the failure by itself. With none, the
  first `skipped` stage, then `ready` (observed skipped work, with its reason and retry time, and an observed
  ready start are shown even when other sources were not read; `milestones.unknown` counts the stages without
  data), then the first `unknown` stage, then `not_started`.
- A task marked `blocked` is `waiting` at `done` ("the task is marked blocked", with the Tasks API's blocker reasons when it gives some) only when no other stage is
  running, waiting or failed; otherwise that stage, with its own blocker and source, decides.
- A loop outcome `waiting_prerequisites` is `waiting` at `start` with the loop's blocker, unless the
  `prerequisites` stage was read as waiting: then that stage names the tasks and decides. The loop's known `since` and `next_retry` stay on the `start` stage.
- `ready` only when prerequisites are observed met, the loop source was read and has no run, and the task is `todo`.
- A stage without an observation is `not_started` when its source was read and `unknown` (blocker `no data: ...`)
  when it was not. Progress is never estimated.
- Text from upstream is cut to 300 characters, control characters and key-like values are removed; a link is kept
  only when it is `https` without credentials (its query string is dropped); other evidence is a short plain
  reference such as a log name.
