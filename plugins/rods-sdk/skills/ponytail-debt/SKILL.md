---
name: ponytail-debt
description: "Report deliberate shortcut: and ponytail: comments, their limits and upgrade triggers. Persist the ledger only when requested."
---

# Ponytail debt
Read and report deliberate shortcut: and legacy ponytail: comments. Respect Git ignore rules, skip binary files, dependencies and build output, and do not interpret prose or keyboard-shortcut notes as debt.
Group rows by file: file:line, what was simplified, stated ceiling, and trigger or upgrade path. Mark comments without a trigger as no-trigger. Do not invent limits or turn deliberate tradeoffs into blocking review findings.
Use rods flow findings --source shortcut --file <path> --json for the persisted ledger. For a fresh read-only scan use rods flow debt --root <path> --json. Summarize the number of markers and missing triggers. Persist only when the user asks, using rods flow debt --persist; do not change source files. Flow collection is separately authorized by enabling its Ponytail adapter.

Adapted from DietrichGebert/ponytail v5.3.2, commit 16352ac229eb08a9598dcae48fe9f2b342567d86. MIT; see ../../LICENSE.
