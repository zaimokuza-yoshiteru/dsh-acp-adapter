# ACP adapter

- For DSH Alpha and RC, use the matching development line (DSH x.y.z → `x.y.z-alpha`) for changes and PRs. Promote verified deployments to `main` per [releasing](docs/releasing.md).
- When DSH's npm `latest` is an RC, keep the adapter's `latest` on the newest compatible, non-deprecated RC. After verifying the exact install and upgrade, follow the [default installation workflow](docs/releasing.md#调整默认安装版本) and test a fresh install by package name. Never promote an Alpha or downgrade `latest`.
- Use Node from `.nvmrc`, pnpm and the exact DSH target from `package.json`. DSH owns input, Host tools and presentation. Agents own their model loop and tools. See [native reuse](docs/native-reuse.md) for the boundary.
- Share `lib/` carefully. Type generation writes to it. Build, prepack and stale-build checks can replace it. Finish these before starting Host consumers and keep the build stable until they close.
- Use isolated profiles and synthetic inputs by default. Keep credentials and history out of logs. Keep local evidence under ignored `.local/`.
- Update the existing owner of a fact. Keep release history in `CHANGELOG.md`, current behavior in the matching Chinese and English guides, and one-off observations in the task report.

Use [review](.agents/skills/adapter-review/SKILL.md) for integration risks, [validation](.agents/skills/adapter-validation/SKILL.md) to choose checks and [release](.agents/skills/adapter-release/SKILL.md) for publication.
