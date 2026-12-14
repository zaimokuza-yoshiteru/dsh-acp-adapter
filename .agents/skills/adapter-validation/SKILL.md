---
name: adapter-validation
description: Choose checks for ACP adapter changes or diagnose a failing adapter test.
---

# Validate the changed behavior

Start with the smallest check that would catch the regression. Extend it for a different consumer or failure mode.

- Logic or contracts — `pnpm exec vitest run <spec>`. Verify the selected count and a meaningful negative case.
- Types, configuration or tooling — `pnpm typecheck`.
- Exports, workers or package contents — `pnpm build`, then exercise the affected built entry or installation.
- Host or UI — choose a matching scaffold and scenario from the [E2E guide](../../../test/e2e/README.md). Inspect affected layouts, themes and focus. For races, pause work at the boundary and observe settlement after the transition.
- Published-package compatibility — `pnpm ci:published` already builds, checks types and runs the serial suite.

Use explicit profiles for live tests within the authorized account and usage scope. Reuse evidence while relevant inputs and environments match. Summarize results and gaps once, distinguishing fixtures, real processes and model calls.
