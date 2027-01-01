---
name: adapter-release
description: Prepare, publish or recover an ACP adapter release.
---

# Release the adapter

Follow the [release guide](../../../docs/releasing.md) and [publish workflow](../../../.github/workflows/publish.yml) for the requested version and commit. Respect existing authorization and repository protections. Preparation alone does not authorize pushing a tag or publishing.

The Registry refresh can change the package without changing the tag. Identify the release by its frozen snapshot and verified tarball. If a job fails or its outcome is unknown, check that run and the npm version before choosing the documented recovery step. Never move a tag or repeat an accepted publication.

For a DSH upgrade, verify the resolved package version and engine match, the bundle and active plugin row, and one user action in both clean and upgraded profiles. A disabled row may reflect a saved preference or a compatibility refusal. Check the launcher diagnostic before suggesting a change.

Monitor the [default install](../../../docs/releasing.md#调整默认安装版本) queued by an RC release. Verify the deployment approval and bare-name boot separately. Keep Alpha off `latest`. A channel update must never republish an existing version.

Report the verified npm version and channel, GitHub Release URL, artifact match and any installation gaps.
