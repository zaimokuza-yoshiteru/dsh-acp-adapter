---
name: adapter-review
description: Review changes to this ACP adapter or assess a DSH upgrade. Use for upstream API reuse, migration, delegation, tool access, UI decisions and recovery.
---

# Review the affected boundary

For a DSH upgrade, identify exact releases and use the target's `dsh-doc/references/upgrading.md`. Guide directories name the version being left. Read the applicable directory even when the delta below lists no guide edits. A prerelease may already include the migration. Check the tagged code when a guide is missing or was added early.

Run `node .agents/skills/adapter-review/scripts/upstream-delta.mjs OLD_DSH_DIR NEW_DSH_DIR` from the adapter for a JSON inventory of two committed trees. Check both SHAs. It counts path changes, package `src/` files, export maps and guide edits. The declared flag covers the current adapter manifest. Inspect removed dependencies in the old manifest. Include apps, vendored services, config patches, event order, slot owners and role actions when tracing a changed contract. File changes alone do not establish an API break.

Trace a changed decision from its producer to the user-visible result, including untracked inputs for local work or the actual base and head for a PR. Pick the relevant failure mode.

- **Agent differences** — Verify the [live peer, advertised capability and request](../../../docs/agent-compatibility.md) against the consumer. Try a similar request from another tool or session. Separate DSH's inbound ACP server, its outbound subagent clients and the adapter's interactive client. A CLI flag or an advertised capability alone cannot confirm a successful request.
- **Authority** — Identify who approves, executes and audits the action. Check what the Agent actually receives. Trace the actual session, parent, turn and execution host behind an effect. A DSH skill grants no permissions. Check message origin before replaying a skill, snapshot or reference. Revocation or a late answer must not grant new access.
- **Recovery** — Distinguish unknown remote acceptance from an accepted effect awaiting persistence. Check replay and cancellation for duplicate effects. Trace stop, archive and confirmed deletion separately, including a partially deleted tree and late writes. Cordis can dispose siblings concurrently, so inspect in-flight writes and pending approvals across unload.
- **Interface** — Compare the [native interaction](../../../docs/native-reuse.md) with the adapter. Can the user see the effective choice, understand an unavailable action and recover without resubmitting?

Before retiring a compatibility path, identify its writer in the current code and supported historical formats. Keep a regression for the user-visible outcome.

Report actionable findings with location, trigger, impact and evidence. Separate unverified risks from reproduced failures.
