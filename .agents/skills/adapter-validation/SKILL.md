---
name: adapter-validation
description: Select checks for ACP adapter changes and diagnose failures in the Host, browser or Agent.
---

# Validate changes

Check the working diff including untracked inputs, [shared resources](../../../AGENTS.md), package scripts and the [E2E guide](../../../test/e2e/README.md). Match evidence to affected paths.

- Module behavior → pnpm exec vitest run with the owning spec and relevant adjacent contracts. Check selected counts.
- Public types, imports or config → pnpm typecheck and relevant compatibility checks. For exports, workers or installation, run pnpm build and the built-artifact or install smoke.
- Native UI or Host → build the plugin, then pnpm test:e2e test/e2e/<scenario>.e2e.ts with the matching DSH scaffold. Its build:artifacts produces a runnable scaffold. build:check consumes existing artifacts. Verify the published dependency separately.
- Optional capabilities → check affected off, on, revoked and remounted states. Observe admission, visibility and cleanup separately.
- Live provider → select profiles explicitly and inspect defaults and costs. Unfiltered suites can include credentialed Devin. Separate no-credential discovery and live model calls.

Reuse evidence when relevant source, generated inputs, lockfile, toolchain, Host, fixtures and provider environment still match. Rerun invalidated checks. For releases include the frozen Registry snapshot and exact artifact.

Diagnose async failures by observing readiness, completion and resource ownership. Prefer isolated roots, atomic ports, explicit barriers and awaited cleanup. Trace request IDs and side effects before attributing replay. Distinguish task budgets from product limits. Report commands, inputs, failures, retries, skipped and pending checks with their scope.
