# ACP 插件存储 / ACP plugin storage

在插件详情展开「ACP 插件存储」可查看插件数据库及其写前日志（WAL）的占用，安排或取消下一次整理。退出使用同一 DSH 数据目录的实例后重新启动。整理需要额外磁盘空间来验证副本并重写数据库。完成后，该面板显示本次释放的空间。

In plugin details, open **ACP plugin storage** to check the size of the plugin database and its write-ahead log, or to schedule or cancel a compaction. Quit all DSH instances sharing that data directory and reopen DSH. Compaction needs additional free disk space for a verified copy and the SQLite rewrite. The panel reports how much space was reclaimed.

新建的插件库在写入时无损压缩有收益的大详情，小详情和压缩后无法节省空间的详情照常内联保存。升级已有的内联库时，新增详情沿用原格式。手动整理成功转换至少一条详情后，后续写入也会自动压缩。整理保留工具历史和审批记录。DSH 会话正文由宿主自己的存储后端管理。

New plugin databases losslessly compress large details on write when the result is smaller. Small details and values that would take as much or more space stay inline. An existing inline database keeps its write format across upgrades. Once manual compaction converts at least one detail, subsequent writes also use compression when beneficial. Compaction preserves tool history and approvals. DSH manages its own conversation records.

## 维护命令 / Maintenance commands

使用插件所支持的 Node.js 版本，在安装此版本插件的目录执行以下命令。将示例路径换成实际的 `<DSH_HOME>/dsh-acp/sidecar.sqlite`。Windows 用户可在 PowerShell 中使用带引号的绝对路径。

Run these commands from this version’s installed plugin directory with a supported Node.js version. Replace the database path with your actual `<DSH_HOME>/dsh-acp/sidecar.sqlite`. Quoted absolute paths also work in PowerShell.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js inspect "/path/to/sidecar.sqlite"
```

在命令行整理或还原前，先退出所有使用该库的 DSH 实例。新建库从建库时起就使用支持压缩的格式，即使只有小详情，降级到不支持压缩的旧插件前也需要还原。已转换的旧库同样需要还原。用当前版本的工具运行 `restore-inline`，为解压后的数据预留足够空间，成功后再安装旧插件。

Quit every DSH instance using this database before either operation. New databases use the compression-capable format from creation, even if they contain only small details. Before downgrading a new or converted database to a plugin that predates compression, run `restore-inline` with this version’s tool. Allow space for the uncompressed data and install the older plugin after restoration succeeds.

```sh
node ./lib/persistence/sidecar-maintenance-cli.js compact "/path/to/sidecar.sqlite"
node ./lib/persistence/sidecar-maintenance-cli.js restore-inline "/path/to/sidecar.sqlite"
```
