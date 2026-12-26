# ACP 插件存储 / ACP plugin storage

[English](#english)

## 整理或降级

**释放空间**。在 **插件详情 → 设置 → 插件维护 → ACP 插件存储** 查看数据库与写前日志（WAL）大小。选择 **下次启动时整理**，退出共享数据库的所有 DSH 实例后重新打开。重启前可以取消。请为验证副本和重写过程留足空间。完成后面板显示回收量。整理保留工具和审批历史，DSH 会话正文由宿主管理。

**回退到不支持压缩的版本**。新库默认启用无损压缩。已有内联库在整理成功转换至少一条详情后才启用。判断是否需要还原时，请查看 `packedFormat`。即使只有小记录，启用了压缩的库也需要还原。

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

**Reclaim space.** Open **Plugin details → Settings → Plugin maintenance → ACP plugin storage** to check the database and write-ahead log (WAL). Choose **Compact on next startup**, quit all DSH instances sharing the database and reopen DSH. Cancel any time before restart. Allow extra space for the verified copy and database rewrite. The panel reports space reclaimed. Compaction preserves tool and approval history. DSH manages conversation text separately.

**Downgrade to a version without compression.** New databases enable lossless compression by default. Existing inline databases enable it once manual compaction converts at least one detail. Check `packedFormat` to decide whether to restore the inline format. A database with compression enabled needs restoration even if all records are small.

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
