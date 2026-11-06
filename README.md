# 全局人格系统（DSH 插件）

DeepSeek Harness 的持久化人格插件：用户级人格卡库、跨会话全局激活、按会话覆盖、任意格式人格导入。

- 设计文档：[docs/global-persona-system-design.md](docs/global-persona-system-design.md)
- 插件源码：[plugins/dsh-persona/](plugins/dsh-persona/)
- 安装：用 `plugin_manager install_bundle` 指向 `plugins/dsh-persona`；以 link 方式安装后，改代码需重载插件（重启 DSH，或触发 profile patch 的 HMR）才生效。

## 当前状态

v1.0 目标版本已实现、安装并验证：

- 注入：主会话 system prompt 中的 `persona` 段（端到端已验证）
- 登录：输入人格名或粘贴人格原文，所有会话共用一份挂载状态
- 设定：关键词命中的 lore 才注入，常驻条目每轮注入
- 卡片：新建 / 编辑（六分节 + lore）/ 导出（.md 或 SillyTavern JSON）/ 删除 / 搜索 / 标签 / 排序
- 导入：文件或拖拽（.md、SillyTavern JSON、纯文本），也可在对话里让模型生成草稿
- 管理：注入预算、子代理继承开关、全库备份/恢复、审计日志、多窗口状态同步
- 工具：`persona_list` / `persona_get` / `persona_save_draft`（无挂载能力）
- UI：侧栏「人格」页（登录 / 卡片 / 草稿 / 设置）+ 对话只读状态片

## 数据目录

`~/.dsh-persona/`（`state.json`、`overrides.json`、`stats.json`、`personas/`、`drafts/`、`sources/`）

## 本地开发

```powershell
cd plugins/dsh-persona
node test-smoke.mjs   # 格式与存储冒烟测试
```
