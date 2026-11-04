# 全局人格系统（DSH 插件）

DeepSeek Harness 的持久化人格插件：用户级人格卡库、跨会话全局激活、按会话覆盖、任意格式人格导入。

- 设计文档：[docs/global-persona-system-design.md](docs/global-persona-system-design.md)
- 插件源码：[plugins/dsh-persona/](plugins/dsh-persona/)
- 安装：用 `plugin_manager install_bundle` 指向 `plugins/dsh-persona`；以 link 方式安装后，改代码需重载插件（重启 DSH，或触发 profile patch 的 HMR）才生效。

## 当前状态

P0 已实现、安装并验证：

- 注入：主会话 system prompt 中的 `persona` 段（端到端已验证）
- 切换：全局激活 + 本会话覆盖（隔离已验证）
- 卡片：单文件 `.md`（frontmatter + 七分节 + lore）
- 导入：对话内粘贴/附件 → 模型提取 → 草稿箱
- 工具：`persona_list` / `persona_get` / `persona_save_draft`（无激活能力）
- UI：输入框人格徽标、切换抽屉、设置页

## 数据目录

`~/.dsh-persona/`（`state.json`、`overrides.json`、`stats.json`、`personas/`、`drafts/`、`sources/`）

## 本地开发

```powershell
cd plugins/dsh-persona
node test-smoke.mjs   # 格式与存储冒烟测试
```
