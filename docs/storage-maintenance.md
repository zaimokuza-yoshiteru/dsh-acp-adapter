# ACP 插件存储 / ACP plugin storage

[English](#english)

## 整理或降级

在 **插件详情 → ACP 插件存储** 可查看插件数据库和写前日志（WAL）的大小。选择「下次启动时整理」，退出共享该库的所有 DSH 实例，再重新打开。执行前可取消。为验证副本和重写数据库留出额外空间；完成后面板显示回收量。

新库自动无损压缩能节省空间的大详情。已有的内联库保留原格式，手动整理成功转换至少一条详情后，新记录才开始自动压缩。整理保留工具和审批历史。DSH 自己的会话正文由宿主管理。

**降级到不支持压缩的插件前**，新库（即使只有小详情）及已转换的旧库均须还原。使用当前版本支持的 Node.js，从当前插件安装目录运行以下命令。将路径替换为实际的 `<DSH_HOME>/dsh-acp/sidecar.sqlite`；PowerShell 也可使用带引号的绝对路径。

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

需要命令行整理时，关闭所有使用此库的 DSH 实例再运行 `compact`。需要降级时，关闭 DSH，为解压的数据预留空间，运行 `restore-inline` 并等待成功，再安装旧插件。

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```

## English

Open **Plugin details → ACP plugin storage** to inspect the database and write-ahead log (WAL). Choose **Compact on next startup**, quit every DSH instance sharing the database, and reopen DSH. You can cancel before the next startup. Allow extra space for the verified copy and database rewrite. The panel reports the space reclaimed.

New databases losslessly compress large details when this saves space. An existing inline database retains its format until manual compaction converts at least one detail. Compaction preserves tool and approval history. DSH manages its own conversation storage.

**Before downgrading to a plugin that predates compression**, restore any new database, even if it contains only small details, and any converted database. Run the maintenance CLI from the current plugin’s installation directory with a supported Node.js version. Replace the path with your actual `<DSH_HOME>/dsh-acp/sidecar.sqlite`. Quoted absolute paths also work in PowerShell.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

For command-line compaction, quit all DSH instances using the database before running `compact`. To downgrade, quit DSH, reserve space for the uncompressed data and run `restore-inline`. Install the older plugin after restoration succeeds.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```
