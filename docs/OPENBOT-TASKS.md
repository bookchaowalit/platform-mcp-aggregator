---
title: OpenBot task status (get_openbot_tasks)
status: current
tags: [mcp, openbot, agent-tasks]
updated: 2026-12-26
---

# OpenBot task status

`get_openbot_tasks` shows how the task messages that the owner's own OpenBot connection sent are doing. It is one
read-only tool on this local stdio server. It starts, stops and sends nothing, and keeps no copy: every answer is read
from OpenBot when asked. Contract: `solo-empire.openbot-tasks.v1`.

Code: `src/openbot-tasks.ts`, `src/tools/openbot-tasks.ts`, `tests/openbot-tasks.test.ts`.

## How it reaches OpenBot

`SOLO_OPENBOT_BRIDGE` names the hub's OpenBot bridge by absolute path: a stdio MCP program that holds the connection's
key itself and offers OpenBot's tools with the prefix `openbot.`. This server never sees the key, gives the bridge only
the usual `HOME`, `PATH` and the like, and calls the three tools below and no others.

The file must be on the machine that runs this server. On the host of OpenBot, name the bridge itself (a `.py` file is
run with `python3`). On another machine, name a small launcher (mode 700) that starts it there; it takes no arguments:

```sh
#!/bin/sh
exec ssh -T -o BatchMode=yes <openbot-host> 'python3 <path of the bridge on that host>'
```

The launcher is not told where an ssh agent listens, so ssh needs a key it can read from a file (as set for that host in
`~/.ssh/config`). With a key that only an agent holds, ssh fails and the tool answers `unavailable`.

The variable takes a file only, never a command line, so nothing in it is read by a shell. The three tools:

| OpenBot tool (0.94, MCP server 1.1.0) | Gives |
|---|---|
| `list_tasks` (`offset`, `limit`) | `receipt`, `taskRef`, `agentId`, `state`, `createdAt`, `text` (first 500 characters), newest first |
| `get_task_result` (`receipt`) | `state`, `answer` (only when completed), `files` |
| `get_usage` | messages sent in the last hour, active ones, cost, hourly limit |

Who may see what is OpenBot's decision: a connection is given only the messages it sent itself, to agents it may still
use. Any other receipt answers `not_found`, the same as one that never existed.

## Query

`receipt` (one message, with its answer and files), or `limit` (1-50, default 25) and `offset`. OpenBot can also
search the text; that is not offered, because a match would hint at words this answer hides. `overdue_after_minutes` (default 60) sets when an active task counts as old. Unknown fields are refused.

## Answer

`source` says whether OpenBot was read: `code` is `ok`, `not_found`, `access_denied`, `unavailable`, `bad_answer` or
`not_configured`. `access_denied` also covers a key without OpenBot's `tasks` permission: its tools are then missing. When `source.available` is false, the empty list says nothing about OpenBot. `usage` comes with
the list only. `truncated` is true when there are more rows. The main read has 30 seconds and
what adds to it (`usage`; the send time, agent and text of a `receipt`) 15 more: what is late is null.

| Field | Meaning |
|---|---|
| `state` | OpenBot's own: `queued`, `starting`, `running`, `waiting_for_person`, `completed`, `failed`, `interrupted`, `cancelled`; anything else is `unknown` |
| `created_at`, `elapsed_seconds` | when it was sent, and how long ago while it is still active |
| `overdue` | active for longer than `overdue_after_minutes`. Old, not proven stuck: there is no heartbeat to prove it |
| `last_observed` | when this server read the state |
| `blocker` | set for `waiting_for_person`; OpenBot gives no other reason |
| `heartbeat`, `finished_at`, `error` | always null: OpenBot does not give them |
| `mentioned_tasks` | Empire task numbers the message text calls a task (`task #677`): a mention, not proof |
| `unknown` | the fields of this row that OpenBot did not give |
| `evidence` | with `receipt` only: `answer` (at most 2000 characters) and `files` (names, types, sizes) |

Text is cut, and key-like values are removed again after OpenBot's own cleaning. From the first word that names a
secret (token, password, API key, credential and the like) to the end, the text is replaced by `[rest redacted]`,
whatever follows the word. Harmless text is lost too, such as "the token count is 5": read it in OpenBot. A value with
no such word before it and no known key shape cannot be recognised. This is a second pass on text that OpenBot has
already cleaned, not a guarantee: a list of names is never complete, so treat the answer as private to the owner.

## With an Empire task

OpenBot has no field for an Empire task, so the text is the only tie: take a number of `mentioned_tasks`
to `get_task_flow`, which stays the only read model of agent tasks. A mention after the first 500
characters is not listed.

## What OpenBot 0.94 does not give

Checked on 2026-12-26 against the tool list of the live connection and the tool definitions of the installed release.

| Wanted | Gap |
|---|---|
| task events or history | no tool |
| heartbeat or last activity of a task | no field: a silent `running` task looks the same as a working one |
| reason of a failure, time it started or ended | kept inside OpenBot, not in any tool's answer |
| server health | no tool for a task connection; only whether it answers |
| routines (`list_routines`, `get_routine_result`), workflows (`list_workflows`, `list_workflow_runs`, `get_workflow_result`) | the tools exist, but each comes with its whole permission group, which also runs, stops and changes them. There is no read-only permission, so they are not used |
| tasks started in OpenBot, by a channel, a routine or another connection | not visible to this connection |
| the thread of a follow-up message | each message is its own row with its own receipt; the row does not name the first one |
