---
name: adapter-review
description: Review a change crossing the DSH and ACP boundary for regressions in user decisions, effects or recovery.
---

# Review the affected boundary

Trace a changed decision from its producer to the user-visible result, including untracked inputs for local work or the actual base and head for a PR. Pick the relevant failure mode.

- **Agent differences** — Verify the [live peer, advertised capability and request](../../../docs/agent-compatibility.md) against the consumer. Try a similar request from another tool or session. A CLI feature alone proves nothing about ACP.
- **Authority** — Identify who approves, executes and audits the action. Check what the Agent actually receives. A DSH skill grants no permissions. Revocation or a late answer must not grant new access.
- **Recovery** — Distinguish unknown remote acceptance from an accepted effect awaiting persistence. Check replay and cancellation for duplicate effects. Cordis can dispose siblings concurrently, so inspect in-flight writes and pending approvals across unload.
- **Interface** — Compare the [native interaction](../../../docs/native-reuse.md) with the adapter. Can the user see the effective choice, understand an unavailable action and recover without resubmitting?

Report actionable findings with location, trigger, impact and evidence. Separate unverified risks from reproduced failures.
