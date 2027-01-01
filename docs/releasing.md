# 发布与回退

## 开发分支

DSH 0.4.0 的 RC 维护线已冻结在插件 `0.4.0-rc.2.6`。`0.4.0-alpha` 保留用于复现和回归对照。新功能、上游适配与常规修复在 `0.4.1-alpha` 上进行。

以 `package.json` 的 `engines.dsh` 为准。Alpha 与 RC 共用对应完整版本号的开发分支。新分支需同时加入 `scripts/ci-runs.ts` 和 `.github/workflows/ci.yml`，不同分支的检查结果不能互用。功能、修复和发布准备都从该分支开始，PR 也合入该分支。完成部署和安装验证后，再通过 PR 将已发布内容及对应文档合入 `main`。

仅改文档时保留当前版本，无需打标签或运行发布工作流。文档 PR 同样合入开发分支。可按 [CI 检查范围](../test/e2e/README.md#ci-检查范围)核对本次运行执行了哪些测试。

## 发布适配器

| 发布类型 | npm 通道 |
| -------- | -------- |
| Alpha    | `alpha`  |
| RC       | `next`   |
| 稳定版   | `stable` |

只填包名时，DSH 会安装 npm 的 `latest`。RC 创建 GitHub Release 后自动排队[检查默认安装版本](#调整默认安装版本)，通过安装验证和部署审批后才会更新 `latest`。正式版需手动发起，Alpha 始终需要明确选择。

### 准备发布提交

1. 对照[原生复用说明](native-reuse.md)核实兼容边界。按 [E2E 指南](../test/e2e/README.md)在 PR 中分别说明 Web、桌面端、协议夹具和真实 Agent 的验证范围。日志、配置与候选包留在已忽略的 `.local/`。
2. 核对 `package.json` 中的插件版本、宿主版本和依赖。在 [CHANGELOG](../CHANGELOG.md) 中为该版本写中英文摘要，发布工作流会用到它。
3. 更新两份 README 和 `docs/plugin-detail*.md`。安装表写明目标 DSH 与对应适配器，保留另一通道已验证的版本。发布状态以 GitHub Releases 为准。仅在本地验证时才用「添加插件」选择候选 `.tgz`。临时路径和“尚未发布”字样不要写入随包分发的页面。确认详情页的 `blob/v<插件版本>/README…` 链接指向本次标签。打包测试会核对详情页和清单。
4. PR 通过必需检查后合入开发分支。核对合并后的提交内容，记录提交 SHA。检出该提交后，可在仓库根目录用已登录的 `gh` 运行 `node scripts/ci-runs.ts`，只读核对该提交的完整 push CI。分支上的绿色徽章也可能来自文档检查。

### 打标签与发布

由仓库所有者在本地用已登录的 `gh` 只读核对。将 `$tag` 设为 `v<version>`，`$sha` 设为已通过 CI 的开发分支完整提交 SHA，两次使用同一组值。

1. 推送前运行 `node scripts/check-release-tag.ts preflight "$tag" "$sha"`。脚本会核对版本、开发分支最新提交、标签占用及保护规则，并检查该提交的 push CI 确实通过三平台兼容性（含 macOS ARM64）、Linux 安装升级和全部 UI 分片。仅通过文档检查或手动运行不能用于发布。
2. 推送后、批准 npm 发布前运行 `node scripts/check-release-tag.ts audit "$tag" "$sha"`。GitHub 的 `Bypassed rule violations` 提示应仅来自所有者首次创建标签所需的[创建例外](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#restrict-creations)。更新和删除由独立规则禁止，任何人都没有例外。

任一步失败都应停止，核对规则、实际推送者和提交。若 GitHub 规则记录尚未出现，可稍后重跑只读检查。禁止重复推送、移动或删除已创建的标签。

[发布工作流](../.github/workflows/publish.yml)在打包前会对标签实际指向的提交再次核对完整 push CI。缺少成功记录或无法核实时，工作流会在冻结目录前停止。默认版本调整使用单独的工作流，无需重发包。

1. 在 Ubuntu 24.04 冻结 [Agent 目录快照](#agent-目录快照)，执行测试、构建、打包和独立安装检查。若引入原生二进制或更换打包工具链，先用同一提交、锁文件和冻结快照在 Linux x64 与 macOS ARM64 各自执行 `pnpm install --frozen-lockfile` 和 `npm pack`，避免跨目录共享 `node_modules` 影响源码映射。随后逐字节比对并验证两端安装。
2. [Windows 文件链接专项](../test/e2e/windows-desktop.md)核对上一步安装包的 SHA-256，再用同一份包在 Edge 和签名版 DSH 桌面端复测。任一端失败都不能进入 npm 发布。升级宿主时需同时核对 Windows 安装器版本及校验值。
3. 通过 `npm-publish` 环境保护后，将已验证的 CI 安装包发布到对应的 npm 通道。
4. `github-release` 任务核对 npm 版本和校验值，创建或复用 GitHub Release，附加同一份安装包。它不会重新打包或覆盖内容不同的同名资产。

### 发布后

```sh
npm view @zaimokuza/dsh-acp-adapter dist-tags --json
npm view '@zaimokuza/dsh-acp-adapter@<version>' version dist.integrity dist.tarball
```

1. 核对 npm 通道、版本、下载地址和校验值，确认 GitHub Release 中的 `.tgz` 与 npm 下载包一致。GitHub 自动生成的 Source code ZIP/TAR 只包含源码。
2. 在匹配的 DSH 中用完整包名验证全新安装和从上一版升级。检查插件运行状态、冷启动、原会话、配置和审批记录。若目标宿主是 DSH 默认版本，完成下方默认版本检查。
3. npm、GitHub Release 和安装验证均成功后，复核两份 README 中的版本、徽章及安装路径。若有出入，通过 PR 修正文档后再合入主分支。

### 调整默认安装版本

在 GitHub 的 `npm-publish` 环境启用必需审阅者和发布标签限制。为 [`npm-default.yml`](../.github/workflows/npm-default.yml) 与 `npm-publish` 环境单独配置 npm 可信发布方，禁用直接发包，开启 [Allow npm dist-tag](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing)。RC 发布和默认安装共用串行队列。发布成功后，到 [Set the default npm install](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/actions/workflows/npm-default.yml) 查看同一标签的检查和审批。

1. 仅允许与 [DSH 默认版本](https://registry.npmjs.org/@deepseek-ai/dsh/latest)精确匹配、同通道且未弃用的最新兼容版。宿主尚未切到目标 RC 时跳过，禁止降级。
2. 工作流核对标签、完整 push CI、公开 npm 索引与 GitHub 附件，等到 npm 下载包逐字节一致后验证精确版本新装。需改动时，先用原宿主安装并启动原 `latest`，再用目标宿主在同一配置升级，检查插件配置、启动和卸载。
3. 确认结果后审批 `npm-publish`。工作流会复查版本、摘要、兼容列表与实时标签，仅在计划仍有效时写入 `latest`。新标签同步后用空白配置只填包名复测。已指向目标时跳过写入，仍检查默认安装。

手动发布正式版、上游切换默认版本或需要恢复时，设置 `tag=v<插件版本>`，使用 `gh workflow run npm-default.yml --ref "$tag" -f install_verified=false` 预览，改为 `true` 请求审批。旧标签按当时的工作流执行，需先人工确认新装和升级。若写入结果未知，先核对 `npm dist-tag ls @zaimokuza/dsh-acp-adapter`。遇到 401 先检查上述可信发布方权限。只重试默认版本工作流，勿重复发布或提交访问令牌。

### 将已部署版本合入 main

从对应的开发分支向 `main` 发起 PR，附上版本标签、发布工作流和安装验证结果。合并前核对 PR 最新提交与发布标签的差异。除本次发布文档外，经单独审查且完整 CI 通过的工作流、测试和工程说明可一并合入，须确认这些改动不影响安装包内容。若开发分支包含未发布的产品改动，从标签另建分支，仅带入本次发布的文档与记录，再向 `main` 发起 PR。通过必需检查后合并。

## 失败恢复与历史补录

npm 已接受版本而 GitHub Release 创建失败时，npm 包不会回滚。先核对 npm 版本和原 CI tarball，再在 Actions 中使用 **Re-run failed jobs** 只重试失败的 Release 任务。重跑整个工作流会再次尝试发布不可覆盖的 npm 版本。Release 生成脚本会复用已有内容，并保留人工编辑。

旧 CI 资产已不可用时，可在当前分支为**已有且已发布**的标签补录 Release metadata。先不带 `--write` 生成 `.local/releases/<tag>.md` 供检查，确认后才写入。请将示例标签换成目标标签。

```sh
node scripts/github-release.ts --tag v0.1.6-alpha.2.0 --backfill --changelog CHANGELOG.md
node scripts/github-release.ts --tag v0.1.6-alpha.2.0 --backfill --changelog CHANGELOG.md --write
```

`--backfill` 仍检查标签、包身份与 npm 发布时间，但无法证明旧 CI tarball 的字节一致性。没有 tarball 时不附加安装包。脚本不会创建或移动标签，也不会调用 `npm publish`。普通发布必须提供工作流已验证的 tarball，不能借补录跳过产物核对。

## Agent 目录快照

目录快照随插件包发布，运行时不联网刷新。发布前的 Registry 同步只有完整验证通过才替换本次构建输入。网络或校验失败时沿用该标签中的已验证快照。实际使用的 JSON、哈希和报告保存在 `release-registry-snapshot` CI artifact，工作流重试应复用它。同步成功可能改变包内容却不回写 Git tag，因此复现发行须使用归档快照或实际发布 tarball，不能只 checkout 标签。

如需离线演练同一次运行的快照复用，在 [Manual checks](../.github/workflows/manual-checks.yml) 勾选 `registry_checkpoint`，首次成功后重跑该任务。

要更新仓库里的回退基线，手动运行 [registry sync 工作流](../.github/workflows/registry-sync.yml)，检查 `registry-snapshot-for-review` 的报告，只将成功验证的两个 JSON 通过普通 PR 放回 `assets/registry/`。`fallback` 结果不代表新目录。目录快照校验也不等于逐个 Agent 的运行验收。

同步报告的 **Agent icons** 会列出需要复核的条目。先看 [图标来源清单](../assets/agent-icons/sources.json) 和[字段说明](../assets/agent-icons/NOTICE.md)。同步只比对固定 ACP CDN 上的图标，网址变化、文件内容变化、新增或缺失 ID、读取失败都交给人工复核。重跑使用首次报告。图标读取失败不阻断目录更新，未知条目使用通用图标。

复核时对照产品官网，确认小尺寸、深浅色和别名。保留证据不足的原图，标记 `unconfirmed`。确认变更后再更新 `icons.json`、来源和摘要，执行 `pnpm exec vitest run test/unit/client/agent-icon.spec.ts test/unit/scripts/agent-icons.spec.ts`。同步不会自动替换素材，也不会检测官网单独换标。

## 桌面版本与回退

跨宿主升级前先按[存储与回退指引](storage-maintenance.md)备份宿主和插件数据，再按[迁移验证步骤](../test/e2e/README.md#版本迁移的补充验证)核对旧会话恢复、审计保留和误降级拒绝。

更新桌面安装包时，先确认精确适配器版本已能从 npm 获取，再更新桌面项目的版本与 Registry integrity 清单，并用其锁定工具链打包、验收。只发布适配器不会更新已有桌面 ZIP。一个平台的结果不覆盖其他平台。

仍需跨越 DSH 0.2.3-alpha.2 → alpha.3 的原生 SQLite 用户，请先按 [DSH SQLite 迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/docs/upgrade-guide/v0.2.3-alpha.2/sqlite-event-rows/guide.zh.md) 停机备份宿主数据库及相关日志。

回退时先核对目标宿主和插件能否读取现有数据，按需离线恢复宿主备份或还原插件数据库。通过匹配版本的 DSH 安装已验证的精确插件版本，再重启宿主、刷新页面。桌面回退还需同步恢复版本和 integrity 清单，重新生成并验收安装产物。
