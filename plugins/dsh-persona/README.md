# dsh-persona

全局人格系统（DeepSeek Harness 持久化插件）。

- **用户级卡库**：`~/.dsh-persona/`，跨工作区、跨 profile 共享。
- **登录 = 输入人格**：左侧「人格」页里输入——输名字挂载已有卡，贴一段人格设定就当场建卡并挂载；登录后状态是「已挂载」，所有主会话共用这一份，没有按会话的覆盖。
- **对话窗快速切换**：输入框左侧的状态片显示当前人格；点开可快速挂载/卸载，完整管理在左侧「人格」页。
- **仅主会话注入**：subagent / teammate / workflow 子代理默认不继承。
- **任意格式导入，且都过 AI**：对话里贴文本或传附件/图片；登录页/卡片页**按内容识别**，不挑扩展名——纯文本、Markdown、JSON、SillyTavern PNG、Word、ODT、EPUB、PDF、HTML、RTF，甚至整包 ZIP 都可以。所有导入先由当前默认模型整理成规范卡（失败才回退确定性解析）；群像卡自动拆成多个角色草稿，背景作为常驻设定注入每张卡。
- **已知 IP 联网补全**：导入知名动漫/游戏/影视角色且卡面信息不足时，自动搜索官方/wiki 资料补全空缺分节与设定，补充内容标注来源 URL；设置页可关闭。草稿逐张提升为卡时也会按记录的作品补全，编辑器另有手动「联网补全」。
- **头像、批处理与组合卡**：PNG 卡自动用原图做头像；卡片可多选批量删除、生成多人「组合卡」；草稿支持一键全部保存；编辑器展示来源链接与所属作品。
- **模型只读**：模型可以列卡、读卡、生成草稿、拆分插图，但没有任何登录/挂载/删除能力。

## 使用

左侧栏「人格」是唯一管理入口，页面内分四个 tab；对话窗口的「人格」状态片可点击，弹出快速挂载/卸载面板。

0. **对话窗快速面板**：点输入框左侧的人格状态片 → 当前挂载卡可「卸载」，已有卡点击即挂载，也可输入人格名回车挂载；面板底部可跳转完整人格页。
1. **登录**：输入人格名（如 `祀`）按「登录」挂载已有卡；也可以把整段人格设定贴进去当场建卡并挂载；或点「选择角色卡文件」/直接拖入文件（SillyTavern PNG、JSON、本系统 Markdown、纯文本都行），导入后立即挂载。「卸载」取消挂载。
2. **卡片**：卡片库工具栏支持 新建 / 导入文件（.md、SillyTavern PNG/JSON、纯文本；也可拖拽文件进来）/ 搜索 / 标签筛选 / 排序；每张卡可 编辑 / 导出 / 删除。
   - 编辑器可改名字、描述、标签、六个分节、示例对话与开场白开关，并在右侧实时预览模型实际收到的文本；「复制开场白」可直接拿去对话里用。
   - 设定条目（lore）可逐条编辑：常驻 / 关键词命中 / 关闭；关键词条目只在当前用户消息命中时才注入，可用「模拟一条用户消息」预览命中结果。
3. **草稿**：模型导入生成的草稿，审阅后「保存并挂载」或删除。
4. **设置**：注入预算（2000–60000 字符）、子会话继承开关、导出备份 / 从备份恢复、最近活动（审计日志）、数据目录说明。

设置里不再有「人格」页；对话窗口里的状态片可点开快速挂载/卸载面板。

## 目录

```
index.js            Host 半：存储、persona 提示词段、工具、HTTP 路由
client.js           Client 半：状态徽标、人格页（main + 侧栏，含编辑器与预览）
lib/cards.js        卡片格式（frontmatter / 分节 / lore）解析与渲染
lib/store.js        用户级存储与状态
test-smoke.mjs      格式与存储的本地冒烟测试（node test-smoke.mjs）
```

## 数据

```
~/.dsh-persona/
├── state.json        当前登录（唯一激活状态）
├── config.json       注入预算 / 子代理继承 / 审计开关
├── stats.json        使用统计
├── audit.jsonl       登录、卡片与导入的审计记录
├── personas/*.md     正式卡
├── drafts/*.md       草稿
├── images/           图片拆分用的原图存档
├── splits/*.json     图片拆分计划（背景 + 每个角色的 bbox/draftId）
└── sources/*.raw     导入原文
```

`overrides.json` 是旧版按会话覆盖的遗留文件，加载时会被清空，不再参与任何解析。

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
