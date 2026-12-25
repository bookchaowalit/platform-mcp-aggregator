---
title: MCP Documentation Index
tags: [mcp, index]
updated: 2026-08-04
status: current
description: Index of MCP server documentation
---

# MCP Documentation Index

Documentation for the Solo Empire MCP server, integrations, credentials, and
operational troubleshooting.

- [MCP Reference](MCP-REFERENCE.md) — tools, credentials, and integration status (**current**)
- [MCP Installation Guide](MCP-INSTALLATION-GUIDE.md) — setup and installation (**current**)
- [MCP Configuration Fixed](MCP-CONFIGURATION-FIXED.md) — **historical** troubleshooting notes
- [MCP Dashboard](MCP-DASHBOARD.md) — **historical** snapshot; use MCP Reference for live status
- [MCP Leantime](MCP-LEANTIME.md) — Leantime integration boundary
- [OpenBot tasks](OPENBOT-TASKS.md) — what `get_openbot_tasks` reads and what OpenBot does not give
- [Remote MCP](https://github.com/bookchaowalit/platform-mcp-remote-worker/blob/main/README.md) — authenticated hosted API tools and persistent client setup

Local implementation lives in this repository (`src/`); hosted API transport is in
[`mcp-remote`](https://github.com/bookchaowalit/platform-mcp-remote-worker/tree/main);
secrets remain outside the repository or in the ignored runtime environment.
