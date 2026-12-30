# ACP 插件存储 / ACP plugin storage

[English](#english)

## 整理或降级

**永久删除会话**。归档、关闭窗口和暂停任务会保留历史。插件运行时收到 DSH 的永久删除确认后，会清理已删除会话在本机插件数据库中的绑定、工具详情、审批记录和交接草稿。为防止迟到的结果或重复请求恢复已删除的内容，库中会保留必要的会话和请求标识。遇到写锁时会重试，仍未完成且成功保存的清理请求会在下次启动时重试。

此操作不删除外部 Agent 服务中的记录、备份或其他会话已收到的内容，也不保证物理覆写磁盘。插件停用期间错过的删除通知不会靠扫描缺失会话补删。

**释放空间**。在 **插件详情 → 设置 → 插件维护 → ACP 插件存储** 查看数据库与写前日志（WAL）大小。选择 **下次启动时整理**，退出共享数据库的所有 DSH 实例后重新打开。重启前可以取消。请为验证副本和重写过程留足空间。完成后面板显示回收量。整理保留工具和审批历史，DSH 会话正文由宿主管理。

**从 DSH 0.4 回退到 0.3**。首次升级前，退出 DSH，备份配置、会话、插件数据库和 `<DSH_HOME>/storages/` 下的 `workspace.json`、`schedule.json`。使用 SQLite 存储这两项时，请备份相应数据库。回退时先另存当前数据，再在停机状态下恢复升级前的备份。旧版无法读取[迁移后的工作区、定时任务和包含 `environment/change` 的会话](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md)。下方的插件还原工具无法转换这些宿主数据。

**回退到不支持压缩的插件版本**。新库默认启用无损压缩。已有内联库在整理成功转换至少一条详情后才启用。判断是否需要还原时，请查看 `packedFormat`。即使只有小记录，启用了压缩的库也需要还原。

### 历史与插件重载

- DSH 管理会话历史。插件可为未加载、未归档且有 ACP 绑定的 JSONL 会话核对错误的空白列表缓存。只有历史、相关记录和缓存均核对通过才重建列表缓存，不改写会话或重发输入。
- 插件数据库保存 ACP 绑定、派发、审计与结算。同一宿主内重载插件时，`acpHostContinuity` 保留在途工作和待补存结果，远端已完成的工具只补存本地结果。不同宿主不共享内存队列。

### 离线检查和还原

1. 退出使用该库的所有 DSH 实例，分别备份插件数据库、DSH 配置与会话。以下命令只处理插件数据库。
2. 在当前插件安装目录使用受支持的 Node.js 运行只读检查。将示例路径替换为实际的 `<DSH_HOME>/dsh-acp/sidecar.sqlite`。

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

3. 若 `packedFormat` 为 `true` 且要降级到不支持压缩的版本，请为解压预留空间，执行还原。成功后重新检查，确认 `packedFormat` 为 `false`，再安装彼此兼容的旧版 DSH 和插件。失败时保留当前版本。

```sh
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```

若只需离线整理，可在完成备份后单独使用下方命令。整理可能启用压缩，请勿在还原后、降级前运行。

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
```

## English

**Delete a chat permanently.** Archiving, closing a window or stopping a task preserves history. When the running plugin receives DSH’s confirmation, it clears the deleted chats’ bindings, tool details, approvals and handoff drafts from its local database. It keeps the identifiers needed to block late writes and duplicate requests. Locked writes are retried. Any pending cleanup saved to disk is retried at the next start.

Deletion leaves the external Agent’s records, backups and copies already delivered to other chats intact. It does not guarantee physical erasure. The plugin cannot infer missed deletions from absent chats while disabled.

**Reclaim space.** Open **Plugin details → Settings → Plugin maintenance → ACP plugin storage** to check the database and write-ahead log (WAL). Choose **Compact on next startup**, quit all DSH instances sharing the database and reopen DSH. Cancel any time before restart. Allow extra space for the verified copy and database rewrite. The panel reports space reclaimed. Compaction preserves tool and approval history. DSH manages conversation text separately.

**Roll back from DSH 0.4 to 0.3.** Before upgrading, quit DSH and back up your profile, sessions, plugin database and the `workspace.json` and `schedule.json` files under `<DSH_HOME>/storages/`. If SQLite stores these two domains, back up the corresponding database. To roll back, quit DSH, save a separate copy of your current data and restore the pre-upgrade backup. Older versions cannot read [migrated workspaces, schedules or sessions containing `environment/change`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.md). The plugin utility below cannot convert that DSH data.

**Downgrade to a plugin version without compression.** New databases enable lossless compression by default. Existing inline databases enable it once manual compaction converts at least one detail. Check `packedFormat` to decide whether to restore the inline format. A database with compression enabled needs restoration even if all records are small.

### History and plugin reloads

- DSH owns history. For unloaded, unarchived JSONL chats with ACP bindings, the adapter can repair an incorrect empty-list marker after verifying history, related records and the cache. This leaves history intact and sends no input.
- The plugin database stores bindings, dispatch, audit and settlement. During a plugin reload in the same Host, `acpHostContinuity` retains work in progress and local results awaiting persistence. Confirmed remote results only need a local write. Hosts have separate memory queues.

### Offline inspection and restoration

1. Quit all DSH instances using the database. Back up the plugin database, DSH profile and sessions separately. These commands affect only the plugin database.
2. Run the read-only check from the current plugin’s installation directory with a supported Node.js version. Replace the example path with your actual `<DSH_HOME>/dsh-acp/sidecar.sqlite`.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

3. If `packedFormat` is `true` and the target version lacks compression support, reserve space for decompression and restore the inline format. Run the check again and verify `packedFormat` is `false` before installing compatible older versions of DSH and the adapter. Keep the current versions if restoration fails.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```

For offline compaction alone, run the following after backing up. Compaction can enable compression. Do not run it between restoration and a downgrade.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
```
