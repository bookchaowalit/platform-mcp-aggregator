# MCP Tool Modules

The MCP server keeps transport, database lifecycle, and shared runtime setup in
`src/index.ts`. Tool registrations are grouped by domain here so a new tool can
be added without making the server entrypoint larger.

`free-images.ts` registers official-API stock intake (`list_free_images`,
`fetch_free_images`). It never scrapes HTML.

`seo-report.ts` registers the Pixiu Watch monthly pack CLI
(`seo_report_status`, `seo_monthly_report`). It never crawls the live site,
never sends the client report, and never invents GA4 numbers.

Each module exports one `register*Tools(context)` function. The public tool name,
description, schema, and response contract must remain backward compatible unless
the MCP version is intentionally changed.

`delivery-context.ts` ลงทะเบียน `get_delivery_context` สำหรับอ่านนิยาม role/workflow,
ชุดเอกสาร, refinement และแม่แบบจาก exporter กลางของ `architecture-docs`.
ใช้ `src/delivery-context.ts` ร่วมกับ owner CLI เพื่อให้ validation และผล JSON ตรงกัน.
tool มี `readOnlyHint=true`, `destructiveHint=false`, `idempotentHint=true`,
`openWorldHint=false`; ผล text และ `structuredContent` ใช้ข้อมูลเดียวกัน.
ไม่มี caller-controlled filesystem/subprocess options และไม่มี raw-output fallback.

`email-accounts.ts` registers `list_email_accounts` and `get_account_services`, read-only views of the hub's
`email-accounts.yaml` (found through `SOLO_EMAIL_REGISTRY`, else `SOLO_REGISTRY_DIR/registries`): which addresses exist and which services each is signed
up to. Every link keeps its `evidence` and `confidence`; an `inferred` or `unknown` link must be reported as
unverified. The registry holds Infisical paths, never secret values.

`task-run.ts` registers `run_task_now`: start one of the owner's agent tasks now by its number. It checks the
request (task number, host `auto|mac`; only the Mac starts a task by number, `dry_run`, `request_id`) and hands exactly those, as separate arguments,
to the hub's targeted runner named by `SOLO_AGENT_TASK_RUNNER`; the runner keeps every rule of the scheduled loop and
its structured answer (outcome, blocker, host, request and run reference, next action) is passed on. A real start asks
the person first (`EMPIRE_MCP_CONFIRM`); a dry run does not. When the runner is not set, missing or silent the answer
is `unavailable`: no scheduled loop is started in its place, because a loop takes the next task, not this one.
Unknown fields are refused (the strict schema is what is registered), so `dryRun` for `dry_run` never starts a task.
When the runner was called and its answer was lost, the blocker says it is not known whether a run was started and
the next action is to ask with the same `request_id`, not to send the request again; the tool is not marked idempotent.

`task-flow.ts` registers `get_task_flow`: a read-only view of where each agent task stands and what blocks it (a summary of all tasks, filters, and every stage of one task). It joins two read sources: the task itself (Tasks API: its status, and its dependencies by the same lookup as `get_tasks`) and the hub's run records named by `SOLO_AGENT_RUN_RECORDS` (the newest run of each task is the one source of its run stages). A source that is not available makes its stages `unknown`, never progress. Contract and rules: `docs/TASK-FLOW-READ-MODEL.md`.

`openbot-tasks.ts` registers `get_openbot_tasks`: a read-only list, or one receipt, of the task messages the owner's own OpenBot connection sent. It goes through the hub's bridge named by `SOLO_OPENBOT_BRIDGE`, which holds the key, and can call three OpenBot read tools only. What OpenBot does not give is null and named in `unknown`. Contract and gaps: `docs/OPENBOT-TASKS.md`.
