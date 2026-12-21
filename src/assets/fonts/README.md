# FontAwesome 子集字体

本目录存放由 `scripts/build-icons.mjs --fonts` 生成的 Font Awesome Free 7.3.1 按需子集字体，
仅包含 `src` 中实际用到的图标字形（不是完整的 Font Awesome 字体；下表为当前值，最新值以 `fa-subsets.json` 为准）：

| 文件 | CSS 字体族 | 字重 | 码点数 | 大小 |
| --- | --- | --- | --- | --- |
| `fa-solid-subset.woff2` | `Panel Icons Solid` | 900 | 65 | 7,072 B |
| `fa-brands-subset.woff2` | `Panel Icons Brands` | 400 | 7 | 1,868 B |

- `fa-subsets.json`：生成清单（码点、字节数、SHA-256、字形数），供 `--check` 校验字体与图标集合是否同步。
- `FontAwesome-LICENSE.txt`：Font Awesome Free 许可证副本（图标 CC BY 4.0、字体 SIL OFL 1.1、代码 MIT），
  来自 `node_modules/@fortawesome/fontawesome-free/LICENSE.txt`。

> 子集属于 SIL OFL 1.1 意义上的修改版，因此字体内部名称已重命名为 `Panel Icons Solid` / `Panel Icons Brands`，
> 不再使用保留字体名 "Font Awesome"；原版权与许可元数据保留在字体中，许可证全文见 `FontAwesome-LICENSE.txt`。
> 图标类名（`.fa-*`）与 Font Awesome 7 保持一致，样式中仍通过 `--fa` 变量 + `::before { content: var(--fa)/"" }` 渲染。

## 重新生成

新增 / 更换图标（`src` 下 `.ts`、`.astro`、`.js` 中出现的 `fa-*` 类名）后，在项目根目录执行：

```powershell
# 一次性安装字体工具到临时目录（不写入 package.json）
python -m pip install --target "$env:TEMP/fa-slim-tools" fonttools brotli
$env:PYTHONPATH = "$env:TEMP/fa-slim-tools"

node scripts/build-icons.mjs --fonts   # 重新生成 icons.css + 子集字体 + 清单 + 许可证副本
node scripts/build-icons.mjs --check   # 校验图标覆盖、无多余图标，以及字体 cmap/名称/轮廓
```

只改普通样式、未增删图标时无需重新子集化字体；可随时运行 `node scripts/build-icons.mjs --check`。
未安装 fonttools 时 `--check` 仍会校验 CSS 与清单哈希，但会跳过对 WOFF2 真实 cmap / 字形轮廓的深度校验。

说明：`src` 中出现的 `fa-chestnut` 属于 Font Awesome Pro 图标，Font Awesome Free 7.3.1 中不存在
（瘦身前引入全量免费 CSS 时同样不渲染），因此生成器会警告并跳过它，不写入 `icons.css` 与字体子集。
