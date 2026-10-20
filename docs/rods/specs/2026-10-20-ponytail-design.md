# Approved design: Ponytail and flow observability

Approved by the user on 2026-10-20 in the implementation request.

Ship a rods-sdk plugin with three normally discoverable Ponytail skills, pinned to
DietrichGebert/ponytail v5.3.2, commit 16352ac229eb08a9598dcae48fe9f2b342567d86,
with MIT attribution. Share compact content across plugin, flow and projections.

Ponytail is opt-in for flows. Interactive instructions are independently off by
default; `rods ponytail lite|full|off` changes only managed project blocks. Flow
calls suppress those blocks temporarily and inject their role-specific content
once. Active compression conflicts block flows but only warn interactively.

Add reliable CLI usage parsers, persisted per-step iterations and run provenance,
historical reports with optional nominal prices, a separate shortcut ledger,
explicit findings retention and recoverable cleanup of finished flow resources.
Preserve local modifications, existing gates and local-only routing.

Validate six independent tasks twice (12 real Codex flows), with fixed models,
isolated context and automatic skills disabled. Separately count shipped prompt
texts offline, including skill metadata and interactive modes, without claiming
that a common tokenizer measures Claude billing exactly.

Acceptance: typecheck, build, complete tests, plugin validation, installed tarball
smoke tests, offline counts and transparent exploratory benchmark results. REA,
additional retrieval tools and package publication are outside this delivery.
