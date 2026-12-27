---
title: Task flow read model (get_task_flow)
status: current
tags: [mcp, agent-tasks]
updated: 2026-12-27
---

# Task flow read model

`get_task_flow` answers, for each of the owner's agent tasks, where it stands and what blocks it. It is one
read-only tool on this local stdio server (the owner's own machine and clients); it starts, retries and changes
nothing, and there is no separate service. ChatGPT reads it through the hub's bridge (`chatgpt-task-flow-mcp.sh`, only this
tool of the server); the owner's screen for agent runs is the Empire Monitor app (#692), which gets the same facts from the
hub's run report. The contract below
is `solo-empire.task-flow.v1` and fields are only added under that name, never renamed or given a new meaning.

Code: `src/task-flow.ts` (model), `src/tools/task-flow.ts` (tool), `tests/task-flow.test.ts` (cases and the table of
every run state), `tests/task-flow-review-fixes.test.ts` (review regressions), `tests/task-flow-facts.test.ts` (decisions, retry times and #932).

## Where the data comes from

Three read sources: the Tasks API, the hub's run records and the hub's task flow facts. Nothing else is read, and no stage
is filled from a file of guesses. Whether a task may start now is not read here:
the loop's own dry run answers that (`loops.run_task` with `dry_run`).

| Source | Read from | Gives |
|---|---|---|
| `tasks` | the Tasks API, as `list_tasks` does | task status, title, the `agent:*` tag |
| `prerequisites` | the Tasks API's dependency lookup (as `get_tasks`), per task | the unfinished tasks it waits for (`blocked_by`) and the blocker reasons of a task marked blocked |
| `decisions` | the hub's facts named by `SOLO_TASK_FLOW_FACTS` (`task_flow_facts.py`, schema `solo-empire.task-flow-facts.v1`): what the decision desk left after its last run | the tasks the owner is asked about, with the question and since when |
| `retries` | the same facts | the earliest time the queue may try a task again |
| `loop_runs`, `sessions`, `pull_requests`, `ci`, `reviews`, `fixes` | the hub's run records named by `SOLO_AGENT_RUN_RECORDS` (`run_records.py list --json --days 7`, schema `solo-empire.agent-run.v1`) | the newest run of each task, read only as far as its own fields say |

`SOLO_TASK_FLOW_FACTS` is an absolute path to `task_flow_facts.py`, run without arguments. Without it, or when one half of its
answer was not read (the desk has not run for 3 hours, the queue's state is damaged, a row has another shape), that source is `available: false` with the
reason; when the queue is paused `retries` is available with the pause as its `reason`, and no task has a retry time.

`SOLO_AGENT_RUN_RECORDS` is an absolute path to `run_records.py` (run as `python3 <file> list --json --days 7`, 60 s
limit, longer than its own pull request lookup; no shell). The reader command is always run: a `.json` path is not read as a copy. Only records with the run schema are read. The records cover
the last 7 days and only this host (no `--all-hosts`), so an older run or another machine's run is not seen.

## One source per task

Per task, the newest run is the one unit: its `task_number`, or for a fix run the branch `agents/task-t<number>` when
that is empty. Its run stages (start, session, pull request, CI, review, fix) come from that unit and from nothing else.
An older attempt's pull request, CI or fix is never carried over to a newer run.

- A task with a run unit reads its run sources from that unit only. A source the unit does not say is `unknown` for
  that task, with the reason `no data: the newest run of this task does not say this`.
- A task without a run unit has no proof of anything: its run stages are `unknown`, with the reason
  `no run of this task in the run records: they cover the last 7 days, this host only, and at most 500 records`. An
  absent record is never `not_started`, and no state is `ready` (see Known gaps). When the run records were
  not read at all, the reason is `no data: ...`.

## What a run record says

The unit says only what its own fields say. The hub's `state` (`state_of` in `run_records.py`) decides what the
job is doing; `phase` and `pr_now` are read where the state does not settle it.

| Run state (`state_of`) | Start | Session | Pull request | CI | Review | Task |
|---|---|---|---|---|---|---|
| `queued`, `starting`, `working` | running (the hub's state decides, in any phase, checking and pushing included) | running with phase `starting`/`working`; other phases unknown | unknown unless the run names one | unknown | unknown | running |
| `stale` with its session still open | complete (it did start) | stalled: waiting for the owner | unknown unless the run names one | unknown | unknown | waiting at session |
| `stale` in phase `checking`, or without a session | waiting for the agent loop | ended, or unknown without a session | unknown unless the run names one | unknown | unknown | waiting at start |
| `working` with phase `checking` | running | ended (the agent's turn is over) | unknown unless the run names one | unknown | unknown | running |
| `waiting_ci` | complete (opened) | ended | open | `pr_now.ci`: running = pending, failing = failed, passed = complete; empty, none or unknown = pending with the hub's `state_note` | `pr_now.review` if given, else unknown | waiting at ci |
| `waiting_review` | complete (opened) | ended | open | `pr_now.ci` as above; passed = complete | `REVIEW_REQUIRED` = waiting; `CHANGES_REQUESTED` = failed; `APPROVED` = complete; empty or unknown = waiting with the hub's `state_note` | waiting at review |
| `waiting_review` with `pr_now` CI passed and review APPROVED (open) | complete | ended | open | complete | complete | waiting at merge, with the hub's `state_note` and the link |
| `complete` with a pull request | complete (opened) | ended | merged, complete only when `pr_now` says MERGED | unknown (a merged run's CI is not read) | `pr_now.review` | waiting at done when the task is not marked done |
| `complete` with explicit `result_saved`, phase ended and no pull request | complete | ended when native session exists, otherwise skipped | skipped (not applicable) | skipped (not applicable) | skipped (not applicable) | by the task's own status |
| `complete` without a pull request | complete when `met_already`, else unknown | ended | unknown | unknown | unknown | by the task's own status |
| `failed`, its opened pull request now CLOSED | complete (opened) | ended | failed (owner) | unknown | unknown | failed at pull request |
| `failed` otherwise | failed | failed | unknown | unknown | unknown | failed at session |
| `failed` with `agent_done` true (the agent's turn ended well, the job's checks or its push failed) | failed | ended | unknown | unknown | unknown | failed at start |
| `unknown`, but the run ended with a pull request | complete (opened) | ended | unknown: GitHub gave no answer | unknown | unknown | unknown, with the run's `state_note` |
| `unknown` otherwise | unknown | unknown | unknown | unknown | unknown | unknown, with the run's `state_note` |

Rules shared by all rows:

- A session exists only with a native link or id: any of `remote.session`, `remote.session_id`, `remote.url`. The
  shown identifier is `session_id`, else `session`. Without one, the session is unknown with the record's `remote.why`
  as its blocker (queued jobs and headless runs), except an explicit completed `result_saved` document with no native session, for which session is skipped.
- A pull request is open or merged only as the hub says. A MERGED pull request of a run the hub does not call
  `complete` is unknown, with the `state_note` as its blocker, and so is its merge.
- CI is read only while the pull request is open. A merged pull request's old failed check is never the blocker.
- A fix run (`kind` `fix`) gives the fix stage: running while it works, waiting for the merge job when it stopped
  reporting (`stale`), done when it is waiting for CI or review or complete, failed when it failed. A failed fix is
  the owner's only when the hub put the pull request on hold (outcome `cannot`) or the task is marked blocked; the merge job tries
  any other again. Its start is unknown.
- The `state_note` (or `detail`) is the blocker text whenever the stage has no blocker of its own.
- Merge: a merged pull request is complete. An open one is waiting at merge only when its CI passed and its review is
  approved (the merge job or the owner acts), or its review is approved and it has no checks at all (its CI stays
  unknown); otherwise merge is not_started.
- A review asked for or not passed before the merge no longer decides anything: the review is then unknown.
- `waiting_since`: only where a source states when the wait began. CI, review and merge: when the hub saw the pull request
  begin to stand so (`pr_stands`; review and merge begin when its checks passed); for CI, without that, the run's `ended`, when
  it pushed. A job that stopped reporting: its last activity. A decision: when the desk first saw the question open. Otherwise null.
- `next_retry`: only when the task is `todo` and its run failed or went silent (start or session): the earliest time the queue
  may try it again, from the source `retries`. A time in the past means at the queue's next look. It is no promise: the queue
  runs one task at a time. Null when both tries are used, the queue is paused, or it is not known.
- A `stale` job never gives a running stage.
- A task the Tasks API marks `blocked` is not started again by the hub: when its run failed or went silent (start,
  session or fix), the owner must act. Without that mark the agent loop tries again.
- A `stale` job whose phase is `checking` (or whose session ended) is not a stalled session: its session is `complete`, and
  its start waits on the agent loop (`the job stopped reporting while checking`, not the owner). Its `waiting_since` is the
  run's last activity.
- Observed time: PR, CI, review and merge are observed at `pr_now.checked` when GitHub gave it (otherwise the read time).
  The run's `updated` time is used only for the start, session and fix stages.

The table is tested row by row in `tests/task-flow.test.ts` ("every state run_records.py state_of can return").

## Owner queue

`waiting_on_owner` is true when the deciding stage is open (waiting, failed or running) and carries the owner's action.
That stage wins over the other stages. It is set only where a stage is made with the owner as its actor: a stalled
session, a failed fix job, a closed pull request, a blocked task, an open question on the decision desk. A failed loop run, a failed CI or review that a fix job
can handle, and a quota that resets by itself are not in the queue. The owner's name in the `actor` text does not decide it.

## The Tasks API's dependencies

With `lookupTasks` (the same lookup as `get_tasks`, batches of at most 100 numbers), each task's `blocked_by` gives its
`prerequisites`. A task the Tasks API does not know, or did not answer for, has no dependency answer: its prerequisites
stay `unknown`. A prerequisite that is in no list is asked for by number, so an archived one is shown with its status
(`done, archived`). The Tasks API lists only so many dependencies of a task: when it says there are more, the blocker says that
the count is of those listed, and with none of the listed ones open the stage is `unknown`, never complete. A lookup that fails leaves the task without a dependency answer. A task marked blocked shows the Tasks
API's blocker reasons. When the lookup answered, the `prerequisites` source is available for that task.

A task the lookup found but the list does not hold (the list failed, or it is not listed) takes its record from the lookup:
its status, title, tags and blocked reasons. So a task the Tasks API marks done is `complete` even when the list failed.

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

`schema`, `generated_at`, `sources` (per source: `available`, `observed_at`, `reason`), `summary` (`tasks`, `by_state`, `waiting_on_owner` (at most 100 numbers) and `waiting_on_owner_total` (the full count), `waiting_on_owner_decision` and `waiting_on_owner_decision_total` (the same for tasks with an open question; null when the decision desk could not be read): counted over every task, whatever the
filters), `matched`, `offset`, `truncated` and `tasks`. The tasks are those tagged `agent:*` plus every task the run
records have a run for.

Each task row:

| Field | Meaning |
|---|---|
| `task`, `title`, `task_status` | from the Tasks API; `task_status` null when it was not read or has no such task |
| `state` | not_started, running, waiting, failed, skipped, complete, unknown (no `ready`: see Known gaps) |
| `stage` | the stage that decides `state`; null when complete |
| `blocker`, `blocker_source` | the blocker as observed and the source it came from |
| `actor` | who or what must act next |
| `waiting_on_owner` | true when the owner must act next |
| `waiting_on_owner_decision` | true when an open question on the decision desk waits for the owner; false when there is none to answer now (the task may still need the owner: read `blocker`) and for a done or cancelled task; otherwise null when the desk could not be read |
| `waiting_since` | when the wait began, only where a run states it (see the rules), else null |
| `next_retry` | the earliest time the queue may try a failed task again (see the rules), else null |
| `last_observed` | the latest time among the stages, null when none |
| `milestones` | `completed` of `total` stages that apply, and how many of them are `unknown` |
| `run_id`, `session_id`, `pr` | the correlation keys, null when not observed |
| `stages` | only with `task`: every stage with `state`, `applicable`, `source`, `blocker`, `actor`, `owner_action`, `waiting_since`, `last_observed` and `evidence` (`label`, `ref`) |

Stages, in order: `prerequisites`, `start` (the loop took the task), `session`, `pull_request`, `ci`, `review`, `fix`,
`owner_decision`, `merge`, `done`. `fix` applies, and counts as a milestone, only when the task's newest run is a fix run.
`owner_decision` applies only to a task the owner is asked about: `waiting` on the owner while the question is open, `waiting` on
the decision desk once it is answered and not carried out yet. A question about a task that is done or cancelled is ignored.
Of several questions about one task an open one counts, then the newest. While an answer waits to be carried out, a failure of the blocked task
from before the question no longer decides; a later one, or one without a known time, does.

## Rules

- `complete` only when the task's own status is `done`. A merged pull request with the task not marked done is `waiting`
  at `done`. A cancelled task is `skipped` at `done`.
- The deciding stage is chosen among the waiting and failed stages. The first waiting stage decides, unless a failed stage
  comes before it: then the furthest failed stage before it decides (a failed stage wins over the waiting ones after it).
  With no waiting stage, the furthest failed stage decides; with neither, the furthest running stage. A fix job that is
  `running` is the remedy in progress and decides until it is done. With none of these: an open owner stage (above), then the
  first `unknown` stage that names a reason, then the first `unknown` stage, then `not_started`. Example: CI running with
  review required or changes requested: CI decides (the review comes after it).
- A task marked `blocked` is `waiting` at `done` ("the task is marked blocked", with the Tasks API's blocker reasons when
  it gives some) only when no other stage is running, waiting or failed; otherwise that stage, with its own blocker and
  source, decides.
- No state is `ready`. A task with no run record is `unknown` with the window as its reason, never `not_started`.
- A stage without an observation is `unknown` (blocker: the window reason, or `no data: ...` when its source was not
  read). `not_started` is only the task's own status (not done) or an open pull request not yet ready to merge. Progress
  is never estimated: `milestones.unknown` counts the stages without data.
- Text from upstream is cut to 300 characters; control characters and key-like values are removed. Evidence is a link
  only when it is `https` without credentials (its query string is dropped); anything else is not evidence.

## Known gaps

- Owner decisions are as old as the desk's last run (see `sources.decisions.observed_at`). A question an AI filed without a task
  number is on the owner's page only.
- No `ready` state: a task that may start now is a question for the loop's dry run (`loops.run_task` with `dry_run`), not
  this read model. So no task is reported `ready`.
- Retry times are of the queue only; when the merge job starts another fix job is not known.
- The run records cover the last 7 days, this host only and at most 500 records. A task with no run in that window is
  `unknown`, not idle.
