---
title: Task flow read model (get_task_flow)
status: current
tags: [mcp, agent-tasks]
updated: 2026-12-25
---

# Task flow read model

`get_task_flow` answers, for each of the owner's agent tasks, where it stands and what blocks it. It is one
read-only tool on this local stdio server (the owner's own machine and clients); it starts, retries and changes
nothing, and there is no separate service. The owner dashboard (#666) can show the same JSON: the contract below
is `solo-empire.task-flow.v1` and fields are only added under that name, never renamed or given a new meaning.

Code: `src/task-flow.ts` (model), `src/tools/task-flow.ts` (tool), `tests/task-flow.test.ts` (cases and the table of
every run state), `tests/task-flow-review-fixes.test.ts` (review regressions).

## Where the data comes from

Two read sources (the Tasks API and the run records), plus the runner's dry run for one task. Nothing else is read, and
no stage is filled from a file of guesses. The source `decisions` is reported unavailable: no source gives owner decisions
to this server yet.

| Source | Read from | Gives |
|---|---|---|
| `tasks` | the Tasks API, as `list_tasks` does | task status, title, the `agent:*` tag |
| `prerequisites` | the Tasks API's dependency lookup (as `get_tasks`), per task | the unfinished tasks it waits for (`blocked_by`) and the blocker reasons of a task marked blocked |
| `decisions` | none yet: always `available: false` with the reason `no source gives decisions to this server yet` | nothing; the stage `owner_decision` is unknown with that reason, does not apply, and decides nothing |
| `loop_runs`, `sessions`, `pull_requests`, `ci`, `reviews`, `fixes` | the hub's run records named by `SOLO_AGENT_RUN_RECORDS` (`run_records.py list --json --days 7`, schema `solo-empire.agent-run.v1`) | the newest run of each task, read only as far as its own fields say |

For one task asked for by number, the hub's targeted runner (`SOLO_AGENT_TASK_RUNNER`) is also asked as a dry run:
for the sources the run records and the Tasks API did not give that task, and to replace the start of an ended run. See the
runner table below.

`SOLO_AGENT_RUN_RECORDS` is an absolute path to `run_records.py` (run as `python3 <file> list --json --days 7`, 30 s
limit, no shell) or to a `.json` copy of its output. Only records with the run schema are read. The records cover
the last 7 days and only this host (no `--all-hosts`), so an older run or another machine's run is not seen.

## One source per task

Per task, the newest run is the one unit: its `task_number`, or for a fix run the branch `agents/task-t<number>` when
that is empty. Its run stages (start, session, pull request, CI, review, fix) come from that unit and from nothing else.
An older attempt's pull request, CI or fix is never carried over to a newer run.

- A task with a run unit reads its run sources from that unit only. A source the unit does not say is `unknown` for
  that task, with the reason `no data: the newest run of this task does not say this`.
- A task without a run unit has no proof of anything: its run stages are `unknown`, with the reason
  `no run of this task in the run records: they cover the last 7 days, this host only, and at most 500 records`. An
  absent record is never `not_started`, and an empty run history never makes a task `ready`. When the run records were
  not read at all, the reason is `no data: ...`.

## What a run record says

The unit says only what its own fields say. The hub's `state` (`state_of` in `run_records.py`) decides what the
job is doing; `phase` and `pr_now` are read where the state does not settle it.

| Run state (`state_of`) | Start | Session | Pull request | CI | Review | Task |
|---|---|---|---|---|---|---|
| `queued`, `starting`, `working`, `stale` | running (the hub's state decides, in any phase, checking and pushing included) | running with phase `starting`/`working`; `stale` = stalled (owner); other phases unknown | unknown unless the run names one | unknown | unknown | running (or waiting at the stalled session) |
| `working` with phase `checking` | running | ended (the agent's turn is over) | unknown unless the run names one | unknown | unknown | running |
| `waiting_ci` | complete (opened) | ended | open | `pr_now.ci`: running = pending, failing = failed, passed = complete; empty, none or unknown = pending with the hub's `state_note` | `pr_now.review` if given, else unknown | waiting at ci |
| `waiting_review` | complete (opened) | ended | open | `pr_now.ci` as above; passed = complete | `REVIEW_REQUIRED` = waiting; `CHANGES_REQUESTED` = failed; `APPROVED` = complete; empty or unknown = waiting with the hub's `state_note` | waiting at review |
| `waiting_review` with `pr_now` CI passed and review APPROVED (open) | complete | ended | open | complete | complete | waiting at merge, with the hub's `state_note` and the link |
| `complete` with a pull request | complete (opened) | ended | merged, complete only when `pr_now` says MERGED | unknown (a merged run's CI is not read) | `pr_now.review` | waiting at done when the task is not marked done |
| `complete` without a pull request | complete when `met_already`, else unknown | ended | unknown | unknown | unknown | by the task's own status |
| `failed` | failed | failed | unknown or closed (CLOSED = failed, owner) | unknown | unknown | failed at session |
| `unknown` | unknown | unknown | unknown | unknown | unknown | unknown, with the run's `state_note` |

Rules shared by all rows:

- A session exists only with a native link or id: any of `remote.session`, `remote.session_id`, `remote.url`. The
  shown identifier is `session_id`, else `session`. Without one, the session is unknown with the record's `remote.why`
  as its blocker (queued jobs and headless runs).
- A pull request is open or merged only as the hub says. A MERGED pull request of a run the hub does not call
  `complete` is unknown, with the `state_note` as its blocker, and so is its merge.
- CI is read only while the pull request is open. A merged pull request's old failed check is never the blocker.
- A fix run (`kind` `fix`) gives the fix stage: running while live, done when it is waiting for CI or review or complete,
  failed when it failed. Its start is unknown.
- The `state_note` (or `detail`) is the blocker text whenever the stage has no blocker of its own.
- Merge: a merged pull request is complete. An open one is waiting at merge only when its CI passed and its review is
  approved (the merge job or the owner acts); otherwise merge is not_started.
- `waiting_since`: only where a run states when the wait began: the run's `ended` for a CI, review or merge wait, and the
  last activity of a stalled session. Otherwise null. `next_retry` is always null: no source gives a retry time.

The table is tested row by row in `tests/task-flow.test.ts` ("every state run_records.py state_of can return").

## The runner's dry run (one task)

With `task` in the query, and only for the sources that the run records and the Tasks API did not give that task, the
server asks `agent_task_now.py <task> --host auto --dry-run` (45 s limit). A dry run starts and records nothing. A source
it fills carries `only_task` in `sources`: it was read for that task, not for the others.

| Runner outcome | Read as |
|---|---|
| `eligible` | prerequisites met; the loop has no run for the task (`ready` when the task is `todo`) |
| `waiting_prerequisites` | `prerequisites` waiting on the tasks it names; without names, `start` waiting with the runner's blocker |
| `quota_exhausted`, `host_unavailable`, `runner_paused` | `start` waiting with the runner's blocker (`quota_exhausted` resets by itself; `runner_paused` is the owner's) |
| `blocked` without a pull request link | `start` waiting for the owner with the runner's blocker |
| `blocked` with a pull request link | `start` waiting for the owner with the runner's blocker; the link is kept, and `pull_request` is unknown (closed only when a source says CLOSED) |
| `already_running` | `start` running (the run is already going; not a completed start) |
| `waiting_pr` | `start` waiting with the runner's blocker; the pull request open (its link is kept) |
| `already_completed` with a pull request link | `start` complete, the pull request merged |
| `eligible` with the task `todo` | `start` ready: the only way a task becomes ready (an empty run history never does) |
| anything else, no answer, or the runner not set up | nothing: the sources stay as they were |

### The runner's answer over an ended run

When the runner is asked about one task and the task's newest run has ended (not live, no open pull request), the runner's
answer of `quota_exhausted`, `blocked`, `runner_paused`, `waiting_prerequisites` or `eligible` becomes the present `start`
stage and the deciding one. The run's own session, CI, review and fix stop deciding: they are not the present run's. The
ended run stays visible as `earlier_run` on the `start` stage (its run id). A live run (`queued`, `starting`, `working`,
`stale`) or an open pull request decides over the runner: the runner is not asked to replace them.

A `quota_exhausted` whose blocker says the task was tried twice without a pull request is not a wait that resets by
itself: `start` waits for the owner (the task's two tries are used up).

## Owner queue

`waiting_on_owner` is true when the deciding stage is open (waiting, failed or running) and carries the owner's action.
That stage wins over a failed CI or review. It is set only where a stage is made with the owner as its actor: a stalled
session, a failed fix job, a closed pull request, a blocked task, a runner pause, a task tried twice without a pull
request. A failed loop run, a failed CI or review that a fix job can handle, and a quota that resets by itself are not
in the queue. The owner's name in the `actor` text does not decide it.

## The Tasks API's dependencies

With `lookupTasks` (the same lookup as `get_tasks`, batches of at most 100 numbers), each task's `blocked_by` gives its
`prerequisites`. A task the Tasks API does not know, or did not answer for, has no dependency answer: its prerequisites
stay `unknown`. A lookup that fails leaves the task without a dependency answer. A task marked blocked shows the Tasks
API's blocker reasons. When the lookup answered, the `prerequisites` source is available for that task.

## Query

All fields optional; unknown fields are refused.

| Field | Meaning |
|---|---|
| `task` | one task number; the row then carries `stages` |
| `state`, `stage` | only tasks in that state / whose deciding stage is that one |
| `waiting_on_owner` | only tasks where the owner must (true) or need not (false) act next |
| `run_id` | only the task whose chosen run carries this run id: its loop run, its fix run or its session |
| `session_id`, `pr` | the task of that agent session or pull request URL |
| `limit` (1-100, default 25), `offset` | paging; rows are ordered by task number, newest first |

## Answer

`schema`, `generated_at`, `sources` (per source: `available`, `observed_at`, `reason`, and `only_task` when it was read
for the asked task only; `decisions` is always unavailable for now), `summary` (`tasks`, `by_state`, `waiting_on_owner`: counted over every task, whatever the
filters), `matched`, `offset`, `truncated` and `tasks`. The tasks are those tagged `agent:*` plus every task the run
records have a run for.

Each task row:

| Field | Meaning |
|---|---|
| `task`, `title`, `task_status` | from the Tasks API; `task_status` null when it was not read or has no such task |
| `state` | not_started, ready, running, waiting, failed, skipped, complete, unknown |
| `stage` | the stage that decides `state`; null when complete |
| `blocker`, `blocker_source` | the blocker as observed and the source it came from |
| `actor` | who or what must act next |
| `waiting_on_owner` | true when the owner must act next |
| `waiting_since` | when the wait began, only where a run states it (see the rules), else null |
| `next_retry` | always null: no source gives a retry time |
| `last_observed` | the latest time among the stages, null when none |
| `milestones` | `completed` of `total` stages that apply, and how many of them are `unknown` |
| `run_id`, `session_id`, `pr` | the correlation keys, null when not observed |
| `stages` | only with `task`: every stage with `state`, `applicable`, `source`, `blocker`, `actor`, `owner_action`, `waiting_since`, `last_observed`, `earlier_run` (the start only) and `evidence` (`label`, `ref`) |

Stages, in order: `prerequisites`, `start` (the loop took the task), `session`, `pull_request`, `ci`, `review`, `fix`,
`owner_decision`, `merge`, `done`. `fix` applies, and counts as a milestone, only when the task's newest run is a fix run.
`owner_decision` never applies for now (see the decisions source).

`earlier_run` is set only on the `start` stage, where a runner's answer replaced an ended run.

## Rules

- `complete` only when the task's own status is `done`. A merged pull request with the task not marked done is `waiting`
  at `done`. A cancelled task is `skipped` at `done`.
- Otherwise the furthest stage that is running, waiting or failed decides the state. A failed CI or review decides even
  over a later waiting review, until its own source reports another state. A fix job that is `running` is the remedy in
  progress and decides until it is done. With none: an open owner stage, then the first `ready` stage, then the first
  `unknown` stage that names a reason, then the first `unknown` stage, then `not_started`.
- A task marked `blocked` is `waiting` at `done` ("the task is marked blocked", with the Tasks API's blocker reasons when
  it gives some) only when no other stage is running, waiting or failed; otherwise that stage, with its own blocker and
  source, decides.
- `ready` only when the runner's dry run says `eligible` and the task is `todo`. Prerequisites and run records alone never
  make a task ready.
- A stage without an observation is `unknown` (blocker: the window reason, or `no data: ...` when its source was not
  read). `not_started` is only the task's own status (not done) or an open pull request not yet ready to merge. Progress
  is never estimated: `milestones.unknown` counts the stages without data.
- Text from upstream is cut to 300 characters; control characters and key-like values are removed. Evidence is a link
  only when it is `https` without credentials (its query string is dropped); anything else is not evidence.
