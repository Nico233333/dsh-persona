# dsh-persona

全局人格系统（DeepSeek Harness 持久化插件）。

- **用户级卡库**：`~/.dsh-persona/`，跨工作区、跨 profile 共享。
- **全局激活 + 会话覆盖**：新会话继承全局人格；任一主会话可单独覆盖，直到手动清除。
- **仅主会话注入**：subagent / teammate / workflow 子代理默认不继承。
- **任意格式导入**：对话里贴文本或传附件/图片，模型提取后写入草稿箱，由用户审阅保存并手动激活。
- **模型只读**：模型可以列卡、读卡、生成草稿，但没有任何激活/删除能力。

## 使用

1. **切换人格**：聊天输入框左侧的「人格」徽标 → 抽屉里每张卡有「仅本会话 / 设为全局」两个动作。
2. **管理卡片**：设置 → 人格。卡片库只读；草稿箱可审阅、保存为正式卡、删除。
3. **导入人格**：在对话里直接贴一段人设（或上传角色卡/JSON/图片），让模型整理；模型调用 `persona_save_draft` 生成草稿，你到设置 → 人格 → 草稿箱里审阅保存，再手动激活。
4. **恢复默认**：抽屉底部「清除本会话覆盖」，或对当前全局卡点「取消全局激活」。

## 目录

```
index.js            Host 半：存储、persona 提示词段、工具、HTTP 路由
client.js           Client 半：输入框徽标、切换抽屉、设置页
lib/cards.js        卡片格式（frontmatter / 分节 / lore）解析与渲染
lib/store.js        用户级存储与状态
test-smoke.mjs      格式与存储的本地冒烟测试（node test-smoke.mjs）
```

## 数据

```
~/.dsh-persona/
├── state.json        全局激活
├── overrides.json    会话覆盖
├── stats.json        使用统计
├── personas/*.md     正式卡
├── drafts/*.md       草稿
└── sources/*.raw     导入原文
```

## 诊断接口（本地只读）

- `GET /api/dsh/persona/state?sessionId=<id>`
- `GET /api/dsh/persona/prompt?sessionId=<id>`
- `GET /api/dsh/persona/diagnostics`

卡格式见 [设计文档](../../docs/global-persona-system-design.md)。

## 故障排查

- **启动闪退**：先校验 profile 的 `cordis.patch.yml` 是否合法 YAML：

  ```powershell
  cd C:\Users\nico\.dsh\profiles\desktop
  node -e "require('js-yaml').load(require('fs').readFileSync('cordis.patch.yml','utf8')); console.log('OK')"
  ```

  不要手改该文件；启用/停用插件一律用 `plugin_manager`。
- **临时停用插件**：`plugin_manager` → `set_bundle`，target `dsh-persona`，enabled `false`。
- **彻底重置人格数据**：先停用插件，再删除 `~/.dsh-persona/`。
