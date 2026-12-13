# ChatGPT Continuous Archive

[English](README.md) · [下载发行版](https://github.com/lsy223622/ChatGPTContinuousArchive/releases) · [使用指南](docs/usage.zh-CN.md) · [GPL-3.0](LICENSE)

将 ChatGPT 会话和附件保存到本机，随时搜索。在浏览器中离线阅读，或打开导出的 Markdown 文件。

![模拟旅行计划，含图文行程表、可选活动和实时预算](docs/screenshots/local-viewer.zh-CN.png)

## 功能

- **实时捕获**保存打开的会话，本机服务离线时将事件暂存到队列。
- **历史同步**按需补录旧会话，支持逐项重试。
- **离线查看器**支持账号切换、全文搜索、公式、代码、Mermaid、图片和部分交互组件。
- **归档工具**可以校验数据，并从原始事件重建 SQLite 索引。

## 快速开始

1. 从同一个[发行版本](https://github.com/lsy223622/ChatGPTContinuousArchive/releases)下载 Windows x64 和 Chromium 扩展压缩包，分别解压。先检查 [Windows 运行库要求](docs/usage.zh-CN.md)。
2. 将 `service` 保留在 `CCA-Archive.exe` 旁边。运行程序，确认归档文件夹，启动服务并点击 **生成配对码**。
3. 打开 `chrome://extensions` 或 `edge://extensions`，开启开发者模式，加载直接包含 `manifest.json` 的已解压扩展文件夹。
4. 在扩展的 **设置** 中输入配对码，点击 **配对本地归档**。开启 **实时捕获**，刷新 ChatGPT 会话。
5. 打开[本地查看器](http://127.0.0.1:8765/viewer)。如需补录旧会话，请启用 **历史同步**。

## 隐私与限制

请保护好归档目录，其中包含会话原文、附件和服务状态。同机程序可读取仅监听回环地址的查看器。历史同步使用浏览器已登录的 ChatGPT 会话。过期或无权访问的文件可能只留下引用。

[安装、使用与恢复](docs/usage.zh-CN.md) · [归档服务 API](services/archive/README.md) · [第三方组件声明](THIRD_PARTY_NOTES.md)
