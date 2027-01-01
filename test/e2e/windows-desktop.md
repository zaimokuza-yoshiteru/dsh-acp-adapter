# Windows 桌面验收 · Windows desktop checks

[常规 Windows CI](../../scripts/windows-user-ci.ps1) 使用临时普通用户、发布版 DSH Web、已打包插件和 Edge。下方命令在当前 Windows 账号下复现桌面与模拟额度检查。需要 Edge 和 PATH 中的 Clang，无需模型登录。

[Windows CI](../../scripts/windows-user-ci.ps1) runs the published DSH Web host and packed plugin as a temporary standard user. To repeat the desktop and simulated quota checks under your own Windows account, use Edge and Clang on PATH. No model login is required.

```powershell
pnpm install --frozen-lockfile
pnpm build
New-Item -ItemType Directory -Force .local | Out-Null
$tarball = (npm pack --ignore-scripts --json --pack-destination .local | ConvertFrom-Json).filename
$candidate = Join-Path .local $tarball
$env:DSH_E2E_BROWSER_CHANNEL = 'msedge'
node scripts/check-agy-account.mjs --tgz $candidate
```

## 会话文件链接 · Session file links

在 [Manual checks](../../.github/workflows/manual-checks.yml) 选择目标分支并勾选 `windows_file_links`，可单独打包复测。自动 [CI](../../.github/workflows/ci.yml) 和[发布检查](../../.github/workflows/publish.yml) 则校验并复用各自 Linux 任务生成的包。打开 `windows-links-<run>-<attempt>`，对照 `web` 和 `desktop` 目录中的截图、插件版本、SHA-256 和 `result.json`。

[专项脚本](../../scripts/check-windows-file-links.mjs)用受控的 Antigravity 回复，在 Edge 和官方签名的 DSH 桌面端各开一个临时配置。检查含空格和中文目录的盘符链接、行号、原生相对路径、刷新后回车，以及流式回复和工作区外链接的拦截。插件从同一个包解压加载，独立安装升级另测。无需账号，不调用在线模型。升级 DSH 时同步核对[桌面安装器](../../scripts/install-windows-link-host.ps1)的官方来源、版本、字节数和 SHA-512。只在 GitHub 托管的临时 Windows x64 环境安装。

Select `windows_file_links` in [Manual checks](../../.github/workflows/manual-checks.yml) to build the chosen branch separately. Automated CI and release checks verify and reuse their respective Linux archives. Compare the screenshots and `result.json` in the `web` and `desktop` folders of `windows-links-<run>-<attempt>`, including the adapter version and SHA-256.

Edge and signed DSH Desktop load the extracted plugin in separate temporary profiles. A scripted Antigravity response exercises Windows drive paths with spaces and Chinese characters, line selection, native relative links and Enter after reload. Streaming and out-of-workspace links must stay blocked. Installation and upgrades have separate checks. No login or live model is involved. When updating DSH, check the official installer source, version, size and SHA-512. Install only on a disposable GitHub-hosted Windows x64 runner.

## 同账号截图 · Same-user capture

在已解锁的交互桌面，用该桌面的普通账号运行以下命令。严格模式只在 DSH 返回当前测试窗口的截图、图像解码尺寸与声明一致且两块颜色正确时通过。锁屏、跨账号、账号未知或无法录屏均会失败。授权仅对本次临时会话生效。

Run the following as the standard user who owns the unlocked desktop. Strict mode requires the DSH screenshot to match the fixture window, decoded dimensions and both colors. A locked desktop, a different or unknown user, or missing support fails this check. Consent lasts only for the disposable session.

```powershell
node scripts/check-agy-account.mjs --tgz $candidate --require-windows-capture
```

[系统对照](../../scripts/check-windows-capture.mjs)可单独运行，需要 Clang++ 和带 C++/WinRT 的 Windows SDK。它在当前进程创建双色窗口，用 [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow) 仅读取该窗口。图像留在内存中，不保存或上传。它不加载 DSH 或插件，结果不能代替上面的严格验收。

The independent [system control](../../scripts/check-windows-capture.mjs) requires Clang++ and a Windows SDK with C++/WinRT. It creates its own two-color window and reads that window alone through Windows Graphics Capture. No image is saved or uploaded. This check does not load DSH or the plugin. Use strict mode above to verify the full path.

```powershell
node scripts/check-windows-capture.mjs
```

CI 在创建临时账号前，按工作流条件用运行器账号执行系统对照。桌面不可用、系统报告不支持或拒绝访问时，查看任务警告和摘要中的具体原因。本地运行遇到这些情况会返回非零退出码。异常错误、帧超时和像素不符始终失败。

When enabled in CI, the control runs on the runner account before the temporary user exists. An unavailable desktop, unsupported capture or denied access triggers a warning and an explanation in the job summary. Those conditions produce a nonzero exit locally. Unexpected errors, frame timeouts and pixel mismatches always fail.

## 如何判读 · Reading the result

- [Office](../../scripts/check-office-preview.mjs)　从「文件」打开三个[样例](fixtures/office)。DOCX 和 PPTX 显示第一页且文本层包含 `Office render content 123`，XLSX 显示 `Render` 工作表和表格。预览前后文件字节应一致。

  Open the three samples in Files. Check page one and the text layer for DOCX and PPTX, the sheet name and grid for XLSX, and unchanged bytes for all three.

- [Computer Use](../../scripts/check-windows-cua.mjs)　先确认智能体模式通过 `run_code` 提供电脑操作，再只将空白测试会话切到传统模式，用测试配置直接验证 Windows 驱动。桌面已锁或状态未知时，验证原生驱动拒绝枚举。桌面解锁时，仅为临时测试窗口提供本会话授权，验证窗口发现与无障碍状态。有截图能力时还要核对图像尺寸和两侧色块。

  Check that the default preset exposes Computer Use through `run_code`. Switch only the empty test session to Legacy mode for direct Windows driver checks with the raw-only provider. Locked or unknown desktops must refuse discovery. On an unlocked desktop, grant session-only access to the fixture, then verify window discovery and accessibility. When capture is available, verify both colors and image dimensions.

- **截图未验证 · Capture unverified**　锁屏、无录屏能力或临时账号共享其他用户桌面时可能出现。若 DSH 的能力查询报错，只有共享桌面且同账号的 WinRT 对照和驱动都报告 `0x8007000E`、调用栈也匹配时，才继续其余检查。

  A passing job can leave capture unverified. A failed DSH capability query is tolerated only on a shared desktop with matching WinRT and driver errors and a matching capture stack. Keep helper logs private.

## 单独验证 · Separate checks

常规 CI 另测[目录启动](../../scripts/check-windows-agent-catalog.mjs)与[官方 Antigravity 未登录状态](../../scripts/check-windows-agy.ps1)。若获准读取现有 Google 账号，可单独运行以下命令，比较 CLI 和插件返回的额度窗口、剩余量、重置时间和套餐。此模式跳过 Office 和桌面驱动检查。

CI also checks catalog launchers and the signed-out Antigravity CLI. With permission to use an existing Google login, compare the plugin against `agy usage --json` using the command below. This mode skips Office and driver checks.

```powershell
node scripts/check-agy-account.mjs --tgz $candidate --live (Get-Command agy.exe).Source
```

验收桌面客户端时，在同一工作区的原生和 ACP 会话打开相同样例，再分别读取并截取仅含测试文字的临时记事本窗口。两条路径均失败时先查宿主和锁屏状态。仅 ACP 失败时核对工具转发与会话错误。

To verify the packaged app, compare native and ACP sessions in one workspace using the same file and a disposable Notepad window containing only test text. If both fail, check the Host and desktop state. For ACP-only failures, inspect tool forwarding and the session error.

Office fixtures © 2026 DeepSeek · [Source](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.3-alpha.4/scripts/fixtures/office-render) · [License](fixtures/office/LICENSE)
