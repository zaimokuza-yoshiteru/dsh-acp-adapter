# 本机存储维护 / Local storage maintenance

在插件详情展开「本机存储」可查看数据库与 WAL 的占用，安排或取消下一次整理。退出使用同一 DSH 数据目录的实例后重新启动。整理需要额外磁盘空间来验证副本并重写数据库。完成后，该面板显示本次释放的空间。

In plugin details, open **Local storage** to check the size of the database and its write-ahead log, or to schedule or cancel a compaction. Quit all DSH instances sharing that data directory and reopen DSH. Compaction needs additional free disk space for a verified copy and the SQLite rewrite. The panel reports how much space was reclaimed.

只有实际发生变化的工具更新才会新增修订。首次整理成功且有可压缩的详情后，新增的大详情也会压缩。再次整理可以回收积累的空闲页。审批记录与工具历史保存在同一数据库中；本机整理会保留两者。

Only changed tool updates add revisions. After the first compaction that converts eligible details, the plugin also compresses new large details. Running compaction again can reclaim newly freed pages. Approval records and tool history share one database and survive compaction.

## 维护命令 / Maintenance commands

使用插件所支持的 Node.js 版本，在安装此版本插件的目录执行以下命令。将示例路径换成实际的 `<DSH_HOME>/dsh-acp/sidecar.sqlite`。Windows 用户可在 PowerShell 中使用带引号的绝对路径。

Run these commands from this version’s installed plugin directory with a supported Node.js version. Replace the database path with your actual `<DSH_HOME>/dsh-acp/sidecar.sqlite`. Quoted absolute paths also work in PowerShell.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

要在命令行整理，或准备切换到不支持压缩的旧插件，先退出所有使用该库的 DSH 实例。选择对应的一条命令。还原会把包括整理后新增内容在内的历史详情恢复到旧格式，需要足够空间存放解压后的数据；命令成功完成后再安装旧版。

Quit every DSH instance using this database before running either operation below. Use `compact` to reclaim space, or `restore-inline` before installing an older plugin. Restoring includes details added since compaction and needs space for the uncompressed database. Finish the restore before switching versions.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```
