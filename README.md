# mcp-aggregator

Local MCP server for Solo Empire (`bookchaowalit/platform-mcp-aggregator`), split from the
`solo-empire` hub (`infra/mcp-server/`, history kept via `git subtree split`)
together with the MCP docs (`docs/`, from the hub's `mcp/`).

## Run

```bash
npm ci
npx tsx src/index.ts      # stdio MCP server
```

Wire it from a harness with `npx tsx <this checkout>/src/index.ts` (the
`solo-empire` registry repo's `.mcp.json` does this).

## Checks

```bash
task check
# or: npx tsc --noEmit && npx tsx --test tests/*.test.ts
```

Run tests with `EMPIRE_CLIENT_CONFIG=/nonexistent` so nothing reaches production APIs.
Tests that need the `ops-toolkit` owner CLI skip clearly when it is absent.

## Sibling repositories (no hub dependency)

| Need | Env var | Default |
|---|---|---|
| Python scripts the tools shell out to (`utils/*.py`, `cli/*.py`, `workflows/*.py`) | `SOLO_OPS_ROOT` or `SOLO_OPS_SCRIPTS_DIR` | `../platform-ops-cli`, scripts in `infra/scripts` |
| Brave bookmark workflow | `SOLO_DATA_LAKE_ROOT` | `../data-lake-pipelines` |
| Delivery workflow, roles, refinement and central templates | `SOLO_ARCHITECTURE_ROOT` | `../architecture-docs` |
| Architecture document tooling (`scripts/delivery_context.py`, SPEC-001). Order: a non-empty `SOLO_ARCHITECTURE_TOOLS` always wins; else the tree's own `scripts/` (legacy); else this default | `SOLO_ARCHITECTURE_TOOLS` | `$SOLO_OPS_ROOT/architecture` (`../platform-ops-cli/architecture`) |
| Email account registry (`email-accounts.yaml`, personal records) | `SOLO_EMAIL_REGISTRY` (file), else `SOLO_REGISTRY_DIR/registries/` | none: the hub launcher passes its `repository-catalog` folder |
| Start one agent task now (`run_task_now`): the hub runner `infra/scripts/agent/agent_task_now.py` | `SOLO_AGENT_TASK_RUNNER` (absolute path to the main copy) | none: without it the tool answers `unavailable` and starts nothing |
| Agent run records (`get_task_flow`, the newest run of each task): `run_records.py list --json --days 7` (`docs/TASK-FLOW-READ-MODEL.md`) | `SOLO_AGENT_RUN_RECORDS` (absolute path to `run_records.py`; the reader command is always run) | none: the run sources stay `unknown` |
| Task flow facts (`get_task_flow`: open owner decisions, retry times): `task_flow_facts.py` of the hub | `SOLO_TASK_FLOW_FACTS` (absolute path to the script) | none: decisions and retry times stay unknown |
| OpenBot task status (`get_openbot_tasks`): the hub's OpenBot bridge, a stdio MCP program that holds its own key (`docs/OPENBOT-TASKS.md`) | `SOLO_OPENBOT_BRIDGE` (absolute path; a `.py` file is run with `python3`, anything else is run itself) | none: the tool answers `not_configured` |
| API endpoints/tokens | `EMPIRE_*_API`, `EMPIRE_AUTOMATION_TOKEN_*`, `EMPIRE_CLIENT_CONFIG` | see `docs/MCP-REFERENCE.md` |

A tool whose script is missing fails with a clear message instead of guessing a path.

## Delivery context

`get_delivery_context` อ่านนิยาม workflow, role, เอกสาร, refinement และแม่แบบกลาง
ผ่าน exporter `scripts/delivery_context.py` เท่านั้น: จาก `SOLO_ARCHITECTURE_TOOLS` ถ้าตั้งไว้ (ชนะเสมอ), ไม่เช่นนั้นจาก `scripts/` ใน document tree (layout เดิม), ไม่เช่นนั้นจาก `platform-ops-cli/architecture` (SPEC-001)
รองรับ `view`: `overview`, `role`, `workflow`, `documents`, `refinement`, `artifact`.
ตัวอย่าง arguments: `{"view":"refinement","role":"business-analyst","step":"BA03"}`.
`role` view ต้องระบุ role; `artifact` view ใช้ `artifact_id` จากผลอ่านก่อนหน้า
และแบ่งหน้าได้ด้วย `offset`/`limit` (เริ่ม 0/8000, สูงสุด 16000 ตัวอักษรต่อหน้า).

ผลใช้ contract `solo-empire.delivery-context.v1` พร้อมเวอร์ชันและ SHA256 ของแหล่งข้อมูล
adapter ตรวจข้อมูลกับไฟล์ก่อนส่งกลับ และคืน error code เมื่อ exporter ขาดหาย
ข้อมูลผิดรูปแบบ หมดเวลา หรือหลักฐานแหล่งข้อมูลเปลี่ยน ไม่คืน raw output หรือ paths
จาก error. ผู้เรียกกำหนด root, path, command หรือ environment ไม่ได้.

ความพร้อมนี้หมายถึง **อ่านนิยามเอกสารได้**; `runtime_integrated` ยังคง `false`
และ `content_truth`, `live_readiness`, `business_acceptance`, `release_authorization`
เป็น `not_verified`. ไม่มีการสร้างงาน อนุมัติ ส่งเอกสารลูกค้า หรือเรียก production API.

MCP นี้ใช้ local stdio. หลังอัปเดต checkout ต้องเริ่ม process ใหม่/เชื่อม session ใหม่
แล้วตรวจ `tools/list` ว่ามี `get_delivery_context`; session เดิมไม่รับ tool เพิ่มโดยอัตโนมัติ.
ยังไม่มี target สำหรับ hosted deployment ที่ระบุไว้ใน repository นี้.
