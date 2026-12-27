---
name: adapter-validation
description: Choose and run regression checks for the ACP adapter, verify a built plugin against DSH or diagnose a failing unit, Host or browser test.
---

# Validate the changed behavior

Start with the smallest check that would catch the regression. Extend it for a different consumer or failure mode.

- Logic or contracts — `pnpm exec vitest run <spec>`. Verify the selected count and a meaningful negative case.
- Documentation — use the [CI coverage guide](../../../test/e2e/README.md#ci-检查范围) to reproduce the documentation checks and confirm which jobs actually ran.
- Types, configuration or tooling — `pnpm typecheck`.
- Exports, workers or package contents — `pnpm build`, then exercise the affected built entry or installation.
- Host or UI — choose a matching scaffold and scenario from the [E2E guide](../../../test/e2e/README.md). Inspect affected layouts, themes and focus. For races, pause work at the boundary and observe settlement after the transition.
- Handoff or delegation — check the original draft, actual recipient, history grant and count of model requests. Exercise an interruption at the changed boundary, then re-open the chat or load a second window. Verify both sides with Team on and off where applicable. Check history consent separately from a DSH search approval.
- Storage or Host migration — exercise a real upgrade and cold restart. For deletion, confirm the archived control survives, the deleted session stays gone after retry and an unrelated live chat still works.
- Published-package compatibility — `pnpm ci:published` already builds, checks types and runs the serial suite.

For UI work inspect the complete page, including the open menu or dialog. Use a narrow 390 px viewport and a desktop window. Check the affected Chinese and English text, both themes, keyboard activation of deferred details, focus and touch access to non-obvious actions. Prefer the target checkout’s `docs/ui-design-review-cases.md` for DSH interaction conventions.

Use explicit profiles for live tests within the authorized account and usage scope. Reuse evidence while relevant inputs and environments match. Summarize results and gaps once, distinguishing fixtures, real processes and model calls.
