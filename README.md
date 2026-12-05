# AI Chatbox (GNOME Shell Extension)

轻量级 GNOME Shell AI 对话扩展，按快捷键即可弹出极简悬浮聊天窗，支持多轮对话、新建对话、主流大模型 API 与自定义端点配置。

## 功能特性

- **全局快捷键**：默认 `Super + Alt + Z`，支持在设置区自由录制修改
- **低资源占用**：懒加载界面与网络会话，关闭弹窗零后台轮询，退出时彻底释放资源
- **极简界面**：纯原生 GNOME `St` 组件构建，流式输出（SSE），支持选中复制与一键复制回复
- **多轮对话 & 新建对话**：保留当前会话上下文，点击「新对话」随时开启新话题
- **主流大模型支持**：内置 OpenAI、Claude (Anthropic)、Google Gemini、DeepSeek、OpenRouter、Moonshot (Kimi)、通义千问、智谱 GLM、xAI、Ollama 本地模型
- **在线获取模型列表**：填写 API Key 后可一键拉取可用模型列表，搜索并点选
- **完全自定义**：支持自定义 API 协议（OpenAI 兼容 / Anthropic / Gemini）、Base URL、API Key 与任意模型 ID
- **双端设置同步**：弹窗内「⚙ 设置区」与 GNOME「扩展设置」窗口实时同步

## 安装与启用

```bash
chmod +x install.sh
./install.sh
gnome-extensions enable ai-chatbox@local.dev
```

> **提示**：在 Wayland 会话下首次安装新扩展后，需注销并重新登录 GNOME（或在 X11 下按 `Alt+F2` 输入 `r` 重载 Shell），随后即可使用 `Super + Alt + Z` 唤出。
