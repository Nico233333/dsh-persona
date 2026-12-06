# dsh-persona

DeepSeek Harness 的全局人格与角色扮演插件：一次挂载，所有主会话共用同一角色；
兼容酒馆角色卡（开场白、示例对话、设定书），有「你的人设」，角色会先开口；模型只读。

完整文档见仓库根目录的 [README](https://github.com/Nico233333/dsh-persona#readme)。

## 安装

这是一个 DSH **bundle** 插件（`dsh.bundle.patch`）。用插件管理器安装指向本目录的
source，然后重启应用：

```text
plugin_manager install_bundle
  target: link:<本目录绝对路径>
```

或从 Git 安装（固定提交）：

```text
plugin_manager install_bundle
  target: git+https://github.com/Nico233333/dsh-persona.git#8535c73bce12149c1120bceb2adb88dd35097037&path:/plugins/dsh-persona
```

需要 DeepSeek Harness 0.2.x（Web / Desktop）。

## 它做什么

- **一个全局挂载状态**：`~/.dsh-persona/state.json`，主会话下一轮生效，重启保留。
- **一个专门的「人格」页**：登录（输入名字或原文）、卡片库与编辑器、草稿、设置。
- **注入有边界**：`<persona>` 段带固定声明、不做宿主变量展开；lore 按最近几轮对话
  关键词命中注入；超出预算先整段省略可选部分再截断。
- **角色扮演**：`{{user}}` / `{{char}}` 换成你的名字与角色名；新对话第一轮用开场白；
  示例对话每轮都带；场景与每轮提醒分节。
- **导入**：酒馆卡（JSON / PNG）按字段原样映射；文本 / Markdown / DOCX / ODT / EPUB /
  PDF / HTML / RTF / ZIP 走模型整理；群像卡与多角色插画可拆成草稿。
- **导出**：酒馆 PNG（V2 + V3）、酒馆 JSON、Markdown。
- **模型只读**：`persona_list` / `persona_get` / `persona_save_draft` /
  `persona_split_image`，没有挂载、修改、删除能力。

## 入口

| 位置 | 内容 |
|---|---|
| 左侧栏「人格」 | 登录 / 卡片 / 草稿 / 设置四个 tab |
| 输入框左侧状态片 | 当前挂载，点开快速挂载/卸载 |
| 编辑器 | 八分节 + lore、开场白选择、实时预览、历史版本、联网补全 |

## 数据

```
~/.dsh-persona/
├── state.json / config.json / stats.json / audit.jsonl
├── personas/  drafts/  sources/  images/  avatars/  splits/
└── history/<id>/        每卡最近 10 个历史版本
```

配置项：`userName`、`userPersona`、`loreScanDepth`（0–10）、`maxRenderedChars`（2000–60000）、
`inheritToSubagents`、`enrichFromWeb`、`audit`。

## 宿主接口

- `GET  /api/dsh/persona/state`、`/prompt`、`/diagnostics`
- `GET  /api/dsh/persona/card?id=`、`/history?id=`、`/search?q=`、`/export?id=&format=markdown|json|png`、`/backup`、`/image?id=`
- `POST /api/dsh/persona/action`（需 `x-dsh-persona-action: 1`）、`/preview`、`/import-file`

## 开发

```powershell
node test-smoke.mjs
```

## License

MIT
