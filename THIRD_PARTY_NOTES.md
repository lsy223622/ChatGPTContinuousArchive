# 第三方组件与许可声明

本项目的浏览器扩展（DOM 适配器启发式）与本地查看器（离线 Markdown / 公式渲染）使用了以下开源项目或参考其公开设计思路。

## 浏览器扩展参考项目

许可证原文副本见 `third_party/` 目录。**本项目未将任何参考项目作为运行时依赖，也未复制其存储、上传或内部 API 实现。**

| 项目 | Commit | 许可证 | 使用范围 |
|---|---|---|---|
| `dialoguesai/chatgpt-shadow-extension` | `4324653da0cc9aa1c82dc1bc6e46ca5274b74eec` | Apache-2.0 | `[data-message-author-role]` 角色节点、`[data-testid="stop-button"]` 流式信号、placeholder/跳过 UI chrome 规则、`/c|/share/<id>` URL 身份、title 提取思路；适配器代码已按本项目协议重写 |
| `thekester/chatgpt-export` | `dcee7e68538e43b5181f8a053d328df3802c4ec3` | MIT | 诊断/capability 脱敏、附件引用元数据与 MIME/文件名清洗辅助函数；其内部 API、历史扫描、附件下载、删除逻辑**未采用** |

## Viewer 离线渲染依赖

| 组件 | 发布版本 / commit | 归档路径 |
|---|---|---|
| markdown-it | [15.0.3](https://github.com/markdown-it/markdown-it/tree/a8c00d474ec9b304fad9b71c16d6fa8b4909279e) | `services/archive/src/cca/web/vendor/markdown-it.min.js` |
| Mermaid | [11.12.3](https://www.npmjs.com/package/mermaid/v/11.12.3) | `services/archive/src/cca/web/vendor/mermaid.min.js` |
| Temml | [0.14.0](https://github.com/ronkok/Temml/tree/4ffdf0e56577c426375d0b2818f8895edb5e5030) | `services/archive/src/cca/web/vendor/temml.min.js` |
| Lucide | [lucide-static 1.91.0](https://www.npmjs.com/package/lucide-static/v/1.91.0) 和 [0.468.0](https://www.npmjs.com/package/lucide-static/v/0.468.0)（仅 GitHub 图标） | `services/archive/src/cca/web/vendor/lucide-icons.js` |

Viewer 使用 npm 发布包中的 markdown-it、Mermaid 和 Temml 浏览器构建文件，以及按需选取的 Lucide SVG 图形。各组件及上游依赖的版权与许可声明随包存放于 `services/archive/src/cca/web/vendor/LICENSES.txt`。
