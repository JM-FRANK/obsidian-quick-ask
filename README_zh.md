# Quick Ask

**简体中文** · [English](README.md)

### 读到哪里，问到哪里。

专注阅读的 Obsidian AI 助手。选中一句话，解释就出现在笔记旁边；也可以把论文、笔记和图片拖进侧栏提问。模型能看到什么，由你决定。

[▶ 观看介绍视频](https://youtu.be/TnbsEHwKNUg) · [快速开始](#快速开始) · [使用指南](docs/user-guide_zh.md) · [下载](https://github.com/JM-FRANK/obsidian-quick-ask/releases) · [求助与反馈](https://github.com/JM-FRANK/obsidian-quick-ask/issues)

<p align="center">
  <a href="https://youtu.be/TnbsEHwKNUg"><img src="assets/video-cover.jpg" width="720" alt="在 YouTube 观看 Quick Ask 1.1 介绍视频" /></a>
  <br />
  <sub>▶ 在 YouTube 观看 80 秒功能演示</sub>
</p>

> **1.1 新功能：**在浮窗中探索选区并分支追问；用 `/undo` 撤回上一轮；在会话中切换角色或模型。[查看更新日志 →](CHANGELOG.md)

## 为什么选择 Quick Ask？

### 就地探索选区

选中一段文字，在右键菜单中选择**快速提问：解释选区**。回答出现在笔记旁的浮窗里，以整篇笔记为上下文，你不用离开正在读的位置。在回答中划选词句继续深挖，或点选推荐的追问，再通过探索树跳回任意分支。[了解选区探索 →](docs/user-guide_zh.md#选区探索)

<p align="center">
  <img src="assets/selection-exploration.gif" width="720" alt="在论文中选中一句话，打开解释浮窗，再就回答中的词句追问并查看探索树。" />
</p>

### 上下文由你决定

把选区或文件拖进侧栏，或输入 `[[` 选择笔记。侧栏只发送你加入的内容，Quick Ask 不会索引整个 Vault。已加入的文件会持续跟踪，后续提问能看到你最新的修改。

<p align="center">
  <img src="assets/context-control.gif" width="720" alt="把一段文字和一篇笔记拖进侧栏，然后就两者提问。" />
</p>

### 每个回答都留着原文

会话保存在本地。你提问的原文留在问题上方，悬浮即可查看全文，几天后回来也能接上思路。

<p align="center">
  <a href="ui-showcase.png"><img src="ui-showcase.png" width="480" alt="Quick Ask 结合上下文解释选中的词语，问题上方保留原始选区。" /></a>
</p>

### 自己的模型，自己的问法

保存多组连接，支持 Responses、Chat Completions 和 Anthropic Messages 三种协议。选择**文献阅读**、**学习出题**或自定义提示词作为角色，之后还能在会话顶部切换角色、模型和思考程度。

<p align="center">
  <img src="assets/model-and-role.png" width="720" alt="会话顶部用于选择角色、模型和思考程度的菜单。" />
</p>

### 改的是提问，不是笔记

发送 `/undo` 撤回上一轮。原始问题、选区和图片会回到输入框，修改后即可重新发送。

### 不止文字

- **图片：**拖入插图或粘贴截图。
- **联网搜索：**需要在线资料时再打开。
- **公式、Mermaid 与表格：**使用 Obsidian 自带的渲染器显示，并附有复制按钮。
- **长对话：**压缩模型上下文，完整本地历史仍然保留。
- **融入 Obsidian：**跟随主题的气泡、可读的推理过程，字号可调。

<p align="center">
  <img src="assets/rich-answers.png" width="720" alt="回答中渲染出公式和 Mermaid 图，旁边的问题附带一张图片。" />
</p>

**轻量、私密：**gzip 压缩后不到 500 KiB。无遥测，没有开发者运营的后端。你的提问只发送到你配置的服务。

## 快速开始

需要**桌面版 Obsidian 1.13.7+**。

1. 在**设置 → 第三方插件 → 浏览**中搜索 **Quick Ask**，安装并启用。
2. 打开 **Quick Ask → 模型连接**，配置 Base URL 与命名 API 密钥，再选择模型和协议。
3. 选中一段文字并选择**快速提问：解释选区**，或打开侧栏拖入选区。

插件免费，需自备提供方 API 访问权限，模型／搜索费用另计。暂不支持移动端和 PDF 输入。

[手动安装与完整配置 →](docs/user-guide_zh.md#手动安装)

## 进一步了解

- [使用指南](docs/user-guide_zh.md)——选区探索、模型连接、角色、思考程度、图片、联网、压缩与备份。
- [厂商联网搜索配置](docs/native-search.md)——受支持的端点与凭据配置。
- [上下文与缓存](docs/context-and-cache_zh.md)——每次请求发送什么，哪些因素影响用量和缓存输入。
- [架构概览](docs/architecture.md)（英文）——一次提问怎样变成请求，以及修改代码从哪里入手。
- [架构决策记录](https://github.com/JM-FRANK/obsidian-quick-ask/tree/main/docs/adr)（英文）——本地会话、模型切换与工具读取权限的设计取舍。
- [更新日志](CHANGELOG.md)——各版本包含的改动。

## 关于你的数据

历史保存在本地。发送问题时，相关上下文会提交给你配置的提供方；模型发现和开启的搜索也会产生网络请求。插件不后台轮询，不能修改笔记或搜索任意 Vault 文件。

[查看网络、费用与隐私详情](docs/user-guide_zh.md#网络费用与隐私)，包括图片导出内容和缓存保留规则。

## 求助与参与

有疑问、缺陷或新想法？欢迎[提交 issue](https://github.com/JM-FRANK/obsidian-quick-ask/issues)。附上版本与复现步骤；布局问题请带上主题和截图，避免包含密钥或私人笔记。

欢迎提交 PR，请先阅读[贡献指南](CONTRIBUTING.md)。本地构建见[开发说明](docs/user-guide_zh.md#开发与许可)。

如果 Quick Ask 对你的阅读有帮助，欢迎通过[爱发电](https://ifdian.net/a/jmfrank)或 [Ko-fi](https://ko-fi.com/smithfrank) 支持开发。

## 致谢

感谢 MoonL ([@Vuiora](https://github.com/Vuiora)) 的浮窗交互设计，为 Quick Ask 的选区探索带来了灵感。

## 许可

版权所有 2026 **FRANK-SMITH** · [Apache License 2.0](LICENSE) · [NOTICE](NOTICE)。依赖许可收录于 `main.js` 和 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
