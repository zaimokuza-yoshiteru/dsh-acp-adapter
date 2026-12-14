---
name: adapter-release
description: Prepare, publish or recover an ACP adapter release.
---

# Release the adapter

Follow the [release guide](../../../docs/releasing.md) and [publish workflow](../../../.github/workflows/publish.yml) for the requested version and commit. Respect existing authorization and repository protections. Preparation alone does not authorize pushing a tag or publishing.

The Registry refresh can change the package without changing the tag. Identify the release by its frozen snapshot and verified tarball. If a job fails or its outcome is unknown, check that run and the npm version before choosing the documented recovery step. Never move a tag or repeat an accepted publication.

Report the verified npm version and channel, GitHub Release URL, artifact match and any installation gaps.
