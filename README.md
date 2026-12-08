<div align="center">

# ChatGPT Continuous Archive

**把你的 ChatGPT 对话持续、自动、本地化地归档到自己的电脑上。**

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2011%20x64-0078D4.svg)](docs/usage.md)
[![Extension: Chrome / Edge MV3](https://img.shields.io/badge/Extension-Manifest%20V3-1f6f4a.svg)](packages/extension/README.md)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20Local--First-black.svg)](docs/architecture.md)

[简体中文](README.md) · [English](README.en.md)

</div>

---

![本地归档查看器](docs/screenshots/local-viewer.png)

<p align="center">
  <img src="docs/screenshots/windows-desktop.png" alt="Windows 桌面端服务状态与配对界面" width="60%" />
  &nbsp;&nbsp;
  <img src="docs/screenshots/chrome-extension.png" alt="Chrome 扩展弹窗" width="32%" />
</p>

## 为什么做这个工具

ChatGPT 的网页端很方便，但长期积累下来的技术问答、排查记录和代码方案，一旦遇到账号异常、会话清理、或者只是想在离线时全文检索某段报错，往往很不踏实。官方的 ZIP 导出是“一次性快照”，每次都要手动申请、等待邮件、解压翻找。

**ChatGPT Continuous Archive (CCA)** 想解决的是一件很朴素的事：**在你日常使用 ChatGPT 的同时，把每一条对话静默、可靠地存进你自己的硬盘里**——既有随时可读的 Markdown 与离线网页查看器，也有不可篡改的原始 JSON 事件与 SQLite 索引。

## 工作原理

```mermaid
flowchart LR
    A["Chrome / Edge 扩展<br/>(实时捕获 + 可选历史同步)"] -->|"持久化队列 (Outbox)"| B["本机归档服务<br/>(127.0.0.1 HTTP API)"]
    B -->|"fsync 原子写入"| C["Raw JSON 事件 + SQLite 索引 + SHA-256 附件"]
    C --> D["Markdown 导出目录<br/>(views/markdown/)"]
    C --> E["本地只读查看器<br/>(/viewer)"]
```

- **不丢消息的投递队列**：浏览器扩展先把捕获到的事件持久化到 `chrome.storage.local`，本机服务确认 Raw 文件 `fsync` 与 SQLite 事务提交后才移除队列项；即使电脑休眠或服务重启，未投递的事件也会自动续传。
- **双格式落盘 + 可离线重建**：原始事件以不可变 JSON 保存，SQLite 索引和 Markdown 视图均可随时通过 `cca rebuild` 从 Raw 事件离线重建。
- **内置本地只读查看器**：打开 `http://127.0.0.1:8765/viewer` 即可按账号切换、全文检索、浏览带代码块与公式渲染的完整会话记录。
- **可选历史同步**：默认关闭，按需开启后会利用当前浏览器登录态拉取过往完整会话树与附件，自动处理限流退避（`429`）与登录态过期暂停（`401`/`403`）。
- **多账号隔离**：不同账号的数据自动路由到独立的归档子目录，互不混杂。

## 快速开始

### 1. 启动本机服务端

- **Windows 桌面端（推荐）**：直接运行 `dist/winui/CCA-Archive/CCA-Archive.exe`（需保留同目录下的 `service` 文件夹）。关闭窗口后会最小化到系统托盘持续运行。
- **Python CLI（3.11+）**：
  ```powershell
  $env:PYTHONPATH = "$PWD\services\archive\src"
  python -m cca init --root .\my-archive
  python -m cca serve --root .\my-archive
  ```

### 2. 构建并加载浏览器扩展

需要 Node.js 22+：

```powershell
npm ci
npm run build
```

打开 Chrome 或 Edge 的扩展管理页（`chrome://extensions` / `edge://extensions`），开启**开发者模式**，点击**加载已解压的扩展程序**，选择 `packages/extension/dist/prod`。

### 3. 配对并开始捕获

1. 在桌面端点击**生成配对码**（或运行 `python -m cca pair --root .\my-archive --rotate`）。
2. 打开扩展弹窗进入 **Settings**，填入本地地址 `http://127.0.0.1:8765` 和一次性配对码，点击 **Pair local archive**。
3. 回到弹窗首页打开 **Live capture** 开关，之后浏览或发送 ChatGPT 消息时即会自动归档。

### 4. 浏览归档

在桌面端点击**打开查看器**，或直接访问 `http://127.0.0.1:8765/viewer`；导出的 Markdown 文件与总目录位于归档目录下的 `views/markdown/_catalog.md`。

## 隐私与本地优先承诺

- **仅监听本机回环地址**：归档服务只绑定 `127.0.0.1`，不向任何外部服务器发送数据，无遥测、无埋点。
- **不保存平台凭据**：扩展与服务端均不持久化 ChatGPT Cookie 或账号密码，本地配对仅使用一次性配对码换取的 Bearer Token。
- **对 ChatGPT 只读**：CCA 不会修改、编辑或删除你 ChatGPT 账号里的任何远端对话。

## 仓库结构

```text
├── packages/extension/   # Chrome / Edge MV3 浏览器扩展（实时捕获与可选历史同步）
├── services/archive/     # Python 本机归档服务、SQLite 索引、Markdown 渲染与 /viewer
├── gui/winui/            # Windows 11 原生托盘桌面端（WinUI 3 + Host IPC）
├── scripts/              # 构建与测试脚本
├── tests/                # 集成测试、端到端测试与合成测试夹具
└── docs/                 # 架构与使用文档
```

## 文档与许可

- [系统架构与存储设计](docs/architecture.md)
- [完整使用、故障排查与从源码构建指南](docs/usage.md)
- [归档服务 CLI 与 HTTP API 文档](services/archive/README.md)
- [第三方组件与许可声明](THIRD_PARTY_NOTES.md) · [GPL-3.0 License](LICENSE)
