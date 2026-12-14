# 安装与使用指南

[English](usage.md) · [项目首页](../README.zh-CN.md)

## 环境要求

使用 Windows 11 x64 和 Chromium、Chrome 或 Edge 116 及以上版本。浏览器策略需允许加载本地扩展。发行版已包含服务，无需安装 Python 或 Node.js。

- [Windows App Runtime](https://learn.microsoft.com/windows/apps/windows-app-sdk/downloads) x64，版本 2.6.5 或更新的兼容 2.x 版本
- [Microsoft Visual C++ x64 运行库](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist)

从同一个[发行版本](https://github.com/lsy223622/ChatGPTContinuousArchive/releases)下载两个压缩包和 `SHA256SUMS.txt`。文件名以 `-chromium.zip` 结尾的是扩展，浏览器需单独安装。用 PowerShell 计算校验值，逐项与校验文件对照。

```powershell
Get-FileHash .\CCA-*.zip -Algorithm SHA256
```

## 安装与配对

1. 将桌面端和扩展分别解压到固定目录。保留 `CCA-Archive.exe` 旁的整个 `service` 文件夹。加载后也要保留扩展文件夹。
2. 运行 `CCA-Archive.exe`。默认归档位置是用户文档下的 `CCA Archive`。如需更改，先停止服务，选择可写的本地文件夹，再启动服务。切换目录不会自动搬迁历史数据。
3. 点击 **生成配对码**。一次性配对码仅供本机扩展使用，重新生成后旧码失效。
4. 在 `chrome://extensions` 或 `edge://extensions` 开启 **开发者模式**，点击 **加载已解压的扩展程序**，选择直接包含 `manifest.json` 的文件夹。
5. 进入扩展的 **设置**，确认归档地址为 `http://127.0.0.1:8765`，输入配对码并点击 **配对本地归档**。
6. 开启 **实时捕获**，在已登录 ChatGPT 的浏览器中刷新会话。待发送队列清空后点击 **打开查看器**，检查账号、会话标题和最后一条回复。

每个浏览器配置文件都要分别配对。切换账号后，请确认查看器中的当前账号。关闭主窗口后，桌面服务仍在托盘中运行。需要完整退出时请使用托盘菜单。

## 界面语言

桌面端和托盘跟随 Windows 显示语言。查看器和扩展默认跟随浏览器语言，中文环境显示简体中文，其他环境显示英文。可在查看器顶栏和扩展设置中分别切换，两个界面独立保存选择。会话内容保留原文。

## 历史同步

在 **历史同步** 下点击 **启用历史同步**。请保持浏览器和服务运行，可以随时暂停和恢复。

| 操作 | 适用情况 |
| --- | --- |
| **手动 → 完整扫描** | 重新读取列出的全部会话，重新访问含图片的页面，重试之前不可用的文件。复用已校验的本地文件。 |
| **手动 → 完整抓取当前会话** | 补抓当前会话的网页内容、内嵌图片和附件 |
| **同步** | 重试列表里的单条失败记录 |

原网页明确标记为不可用的图片显示为图片图标，悬停可查看原因。没有此标记且未保存的图片显示“图片未归档”。定期扫描跳过已确认不可用的文件。

部分图片必须由 ChatGPT 页面加载。扩展按需打开专用扫描窗口，在一批任务内复用。请保持窗口部分可见，避免手动滚动或导航。最小化或完全遮挡可能暂停滚动，恢复可见后继续。任务结束时扩展关闭仍由它管理的扫描页。

## 离线阅读

在[本地查看器](http://127.0.0.1:8765/viewer)搜索标题或正文，选择结果定位消息。公式、图片、Mermaid 和支持的交互组件在本地渲染。表单预览不会向 ChatGPT 发送消息。Mermaid 图表可展开查看源码，语法错误或含自定义配置的图表保留源码。

消息、网页补抓和附件下载分别计数。即使消息已保存，个别附件仍可能缺失。Markdown 目录入口是归档根目录或对应账号子目录下的 `views/markdown/_catalog.md`。

## 故障排查

| 现象 | 处理方式 |
| --- | --- |
| 桌面端打不开 | 检查 x64 运行库及解压后的 `service` 文件夹 |
| 服务不可用 | 查看托盘中是否已有实例，以及 8765 端口是否冲突 |
| 会话列表为空 | 检查配对状态、账号、归档路径和待发送队列，刷新 ChatGPT 标签页 |
| 未能确认首尾或中间图片消息 | 恢复扫描窗口可见，等待加载完成后重试 |
| 同步暂停 | 登录失效时重新登录，限流时等待提示的恢复时间 |
| 文件返回 403、404 或 410 | 在原会话核对文件访问权限，恢复后手动重试。文件删除或过期后可能无法恢复 |

## 备份、迁移与升级

1. 暂停同步，等待发送完成，从托盘退出桌面端。
2. 备份整个归档目录，包含账号、事件、索引、文件和状态。妥善保护备份。只复制 Markdown 或 SQLite 无法完整恢复。
3. 将新桌面端解压到新目录，先用归档副本测试。将扩展更新到原扩展目录，在浏览器中重新加载，刷新 ChatGPT 标签页。
4. 核对账号、代表性会话和附件，必要时重新配对。回退时先退出程序，再恢复旧程序和升级前的归档备份。

## 从源码运行

服务需要 Python 3.11+，构建扩展需要 Node.js 22+。从仓库根目录在 PowerShell 中执行以下命令。浏览器加载 `packages/extension/dist/prod`。命令行和桌面端使用相同的默认端口，请先停止桌面服务。

```powershell
npm ci
npm run build
$env:PYTHONPATH = "$PWD\services\archive\src"
python -m cca init --root .\my-archive
python -m cca serve --root .\my-archive
```

使用 `python -m cca pair --root .\my-archive --rotate` 更换配对码。命令行和 HTTP API 详见[服务参考](../services/archive/README.md)。

## 校验与恢复

停止服务，备份归档，按上文设置 `PYTHONPATH`。将示例路径替换为目标归档或账号目录。先检查报告和重建索引，再执行最后一条命令应用重建结果。

```powershell
python -m cca verify --root .\my-archive
python -m cca rebuild --root .\my-archive
python -m cca rebuild --root .\my-archive --apply
```

## 测试与发行构建

依次运行核心、桌面和浏览器测试。桌面测试需要 Pillow，浏览器测试使用 Playwright Chromium。构建 Windows 应用还需要 Visual Studio C++ x64 工具、Windows SDK、WinUI 投影文件和 PyInstaller。

```powershell
npm test
npm run test:gui
npm run test:e2e
./scripts/build-gui.ps1
```

推送 `v1.2.3` 这样的稳定版本标签会触发[发行工作流](../.github/workflows/release.yml)，运行测试并发布 Windows x64 软件包、Chromium 扩展和 SHA-256 校验文件。扩展版本号取自标签。
