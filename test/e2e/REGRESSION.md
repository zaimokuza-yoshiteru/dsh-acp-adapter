# 历史回归记录

当前版本的测试入口见 [E2E 指南](README.md)。过往结果对应当时的宿主、Agent 和模型，可在发行标签中查阅。

- [RC.3.1 及更早的验收原文](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.2-rc.3.1/test/e2e/REGRESSION.md)涵盖各平台、Agent 与已知失败，包括当时对旧版 Devin 和已退役 Kimi 的检查。本地可用 `git show v0.2.2-rc.3.1:test/e2e/REGRESSION.md` 查阅。
- [旧版真实 Agent 专项记录](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.2-rc.3.1/test/e2e/README.md#真实-agent-冒烟)保留 Devin CI 运行、CodeBuddy 长任务、Antigravity 与 Qwen 的实测配置和覆盖限制。
- [RC.4 的 Devin Teams 专项](https://github.com/zaimokuza-yoshiteru/dsh-acp-adapter/blob/v0.2.3-alpha.4.5/test/e2e/REGRESSION.md)记录成员审批、共享任务、停止及恢复的实测范围。旧版记录不能证明当前宿主或账户的行为。

当前 [Web 跨宿主升级、Windows 旧会话和数据库还原](README.md#版本迁移的补充验证)有各自的验证入口。具体结果见对应版本的 CI 或 PR。
