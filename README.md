# ChatGPT Continuous Archive

[English](README.en.md) · [下载发行版](https://github.com/lsy223622/ChatGPTContinuousArchive/releases) · [安装与使用](docs/installation.md) · [GPL-3.0](LICENSE)

ChatGPT Continuous Archive（CCA）将 ChatGPT 会话与附件保存到本机。浏览器扩展负责采集，Windows 桌面端管理本地服务。归档后可以离线搜索、阅读和导出 Markdown。

![本地归档查看器](docs/screenshots/local-viewer.png)

## 功能

- **日常归档**　记录打开的会话，服务短暂离线时保留待发送事件。
- **历史同步**　按需扫描已登录账号的历史会话，查看进度并重试失败项。
- **本地阅读**　按账号切换和搜索，查看公式、代码、Mermaid 图表、图片和部分交互组件。
- **数据管理**　保留原始事件和 SQLite 索引，可校验归档并从原始记录重建索引。

## 快速开始

1. 从 [Releases](https://github.com/lsy223622/ChatGPTContinuousArchive/releases) 下载同一版本的 `windows-x64.zip` 和 `chromium.zip`，分别解压。Windows 11 x64 需要 Windows App Runtime 2.6.5 或更高的兼容 2.x 版本和 Visual C++ x64 运行库。
2. 保留 `service` 文件夹，运行 `CCA-Archive.exe`。确认归档位置，启动服务并点击 **生成配对码**。
3. 在 `chrome://extensions` 或 `edge://extensions` 开启开发者模式，选择 **加载已解压的扩展程序**，指向包含 `manifest.json` 的文件夹。
4. 在扩展 **Settings** 中填写配对码，点击 **Pair local archive**。返回并打开 **Live capture**，刷新 ChatGPT 会话。
5. 点击桌面端 **打开查看器**，或访问 [本地查看器](http://127.0.0.1:8765/viewer)。要补录旧会话，请在扩展中启用 **History sync**。

## 隐私与限制

归档目录包含会话原文、附件和服务状态。请限制目录访问权限，避免共享或提交到版本库。查看器仅监听本机回环地址，同机程序可读取。历史同步使用浏览器当前登录的 ChatGPT 账号，过期或无权访问的文件可能只留下引用。

## 文档

- [安装、同步、升级和故障排查](docs/installation.md)
- [命令行、恢复与源码构建](docs/usage.md)
- [归档服务与 API](services/archive/README.md)
- [第三方组件](THIRD_PARTY_NOTES.md) · [许可证](LICENSE)
