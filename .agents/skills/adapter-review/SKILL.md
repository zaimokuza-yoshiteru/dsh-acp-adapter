---
name: adapter-review
description: Review ACP behavior, user decisions and native UI against the actual producer and consumer.
---

# Review affected paths

For local work include uncommitted files. For a PR verify its base and head. Trace changed interfaces from the shipped entry through the pinned Host and Agent. Consult [native reuse](../../../docs/native-reuse.md), applicable requirements and implemented source. Scope the checks below to reachable behavior.

- Follow user decisions from setup to recovery. Preserve required approvals, show unavailable actions and avoid duplicate switches or submissions. Verify current connection capabilities, native admission, handoff and restoration. CLI support alone cannot establish ACP support.
- Inspect Agent-facing context, tools, schemas and results. Make permissions and effects explicit, preserve retrieval paths for omitted details and avoid duplicating context. DSH skills grant no tools or permissions.
- Distinguish retries from new requests and unknown remote acceptance from confirmed effects awaiting persistence. Check stable error identifiers, safe recovery and externally observable outcomes including a negative case.
- Track mutable state to its Host or service owner. Exercise enable, revoke, late mount and disposal. Cordis sibling cleanup can overlap. Pause a dependent operation, unload and verify accepted work and durable writes settle before resources disappear. Preserve pending approvals and cross-reinstall recovery.
- Reuse DSH primitives, tokens and localized text. Inspect actual screenshots at desktop and 390 CSS px, light and dark. Check keyboard focus, touch, hover, viewport edges and dismissal. Preserve important state, accessible names, actions and error details. Check affected platform chrome locally where available.
- Review diagnostics and docs for privacy and actual serialized behavior. Use [validation](../adapter-validation/SKILL.md) and report findings with location, impact, evidence and limits.
