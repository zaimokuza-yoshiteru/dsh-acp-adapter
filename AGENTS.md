# Working on the ACP adapter

DSH owns input admission, host tools and presentation. Each ACP Agent owns its model loop and tools. Follow [native reuse](docs/native-reuse.md) and the exact published DSH packages pinned in package.json. Use a matching DSH_UPSTREAM_CHECKOUT for source and browser checks. Prefer native entry points when they preserve permissions, continuity and persistence without extra setup.

- Use Node from .nvmrc and pnpm from package.json. Run focused checks for changed behavior. See [validation](.agents/skills/adapter-validation/SKILL.md) for commands and evidence, [review](.agents/skills/adapter-review/SKILL.md) for integration risks and [release](.agents/skills/adapter-release/SKILL.md) for publication.
- Coordinate writers and readers of shared lib/, generated types and running Host profiles across tasks. Build before Host checks. Never rebuild or run prepack or check:stale-build while a consumer is active. Independent read-only checks can run in parallel.
- Keep scratch profiles, logs and artifacts under ignored .local/. Protect credentials and history. Use isolated fixtures by default. Real Agent calls must stay within the authorized account, model and usage scope.
- State what changed, how it was verified and any untested cases. Distinguish controlled fixtures, real Agent observations and historical results.
