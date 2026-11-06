# 插件索引（Discover）

这个目录是 DSH **发现**（插件市场）可读取的格式 1 索引。

```text
https://raw.githubusercontent.com/Nico233333/dsh-persona/main/market/index.json
```

## 怎么用

1. 打开 **插件** → 在「实验性插件」下启用 **自定义插件索引**；
2. 进入 **发现** → **添加索引源** → 粘贴上面的 URL；
3. 搜索 `dsh-persona` → 安装 `1.7.0`（来源是本仓库固定提交 `b1a4e58` 的
   `plugins/dsh-persona` 目录）；
4. 重启应用。

索引只是元数据：DSH 会校验 JSON 格式，但不会预先安装任何东西；安装前确认框会显示
Git 仓库、提交与目录。只添加你信任的索引源。

## 索引内容

- **name**：`dsh-persona`
- **version**：`1.7.0`（`engines.dsh: >=0.2.0`）
- **source**：`git` · `https://github.com/Nico233333/dsh-persona` ·
  commit `b1a4e58e385e52e4dfcc9bfd6c25cd95aa7af841` · path `plugins/dsh-persona`
- **icon**：内联 SVG（来自 `plugins/dsh-persona/icon.svg`）

索引由 [`@deepseek-ai/dsh-plugin-market-index`](https://github.com/deepseek-ai/deepseek-harness)
的 `parseMarketIndex` 校验通过后提交。格式说明见
[DSH 插件索引文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)。

## 更新版本

发布新版本时：

1. 提交并打 tag（`vX.Y.Z`）；
2. 把 `market/index.json` 里的 `versions` 增加一条新条目，`commit` 指向该提交；
3. 重新跑一遍格式校验（或在 DSH 的「管理索引源…」里看是否有报错）；
4. 推送。
