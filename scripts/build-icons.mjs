#!/usr/bin/env node
/**
 * FontAwesome 按需子集生成器。
 *
 * 用法（在项目根目录执行）：
 *   node scripts/build-icons.mjs            扫描 src 中实际用到的图标 → 生成 src/styles/icons.css
 *   node scripts/build-icons.mjs --fonts    生成 CSS，并重新子集化 src/assets/fonts/ 下的字体
 *   node scripts/build-icons.mjs --check    只读校验：图标覆盖、无多余图标、字体子集覆盖
 *
 * 实现说明：
 * - 图标清单来自对 src 目录下 .ts / .astro / .js 文件中 `fa-*` token 的扫描；样式前缀
 *   （fa-solid / fa-regular / fa-brands / fa-classic）不算图标。
 * - 图标类名 → 码点的映射直接解析自 node_modules 中安装的
 *   @fortawesome/fontawesome-free 的 css/fontawesome.css（solid）与 css/brands.css（brands），
 *   因此 FA 的别名类（如 fa-cloud-upload-alt、fa-sliders-h、fa-shield-alt、fa-gauge-high）
 *   会各自映射到真实码点；`fa-plus` 这类 ASCII 图标（U+002B）也能正确解析。
 * - 仅生成使用到的图标规则；未定义的 token（例如 Font Awesome Free 中不存在的 Pro 图标）
 *   会给出警告并跳过，行为与引入全量 CSS 时一致。
 * - 字体子集化复用 Python 的 fonttools（brotli 用于 WOFF2），不新增任何项目依赖：
 *     python -m pip install --target "$env:TEMP/fa-slim-tools" fonttools brotli
 *     $env:PYTHONPATH = "$env:TEMP/fa-slim-tools"
 *   也可用 `--user` 安装；脚本通过 `PYTHON` 环境变量或 PATH 中的 `python` 调用。
 * - 子集字体按 SIL OFL 1.1 的保留字体名条款重命名为 "Panel Icons Solid" / "Panel Icons Brands"，
 *   并保留版权/许可元数据，同时把 Font Awesome 的 LICENSE.txt 复制到 src/assets/fonts/。
 * - `--fonts` 会写入清单 src/assets/fonts/fa-subsets.json（码点、字节数、SHA-256、字形数），
 *   `--check` 无需 fonttools 也能据此发现字体与图标集合不同步；装有 fonttools 时还会额外
 *   校验 WOFF2 的真实 cmap、字体名称，并把每个字形轮廓/字宽与 FA 原字体逐一比对。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = join(ROOT, "src");
const FA_DIR = join(ROOT, "node_modules", "@fortawesome", "fontawesome-free");
const FA_CSS_DIR = join(FA_DIR, "css");
const ICONS_CSS = join(SRC_DIR, "styles", "icons.css");
const FONTS_DIR = join(SRC_DIR, "assets", "fonts");
const MANIFEST = join(FONTS_DIR, "fa-subsets.json");
const LICENSE_COPY = join(FONTS_DIR, "FontAwesome-LICENSE.txt");

/** 参与扫描的源码扩展名（与任务约定一致）。 */
const SCAN_EXTENSIONS = new Set([".ts", ".astro", ".js"]);
/** 仅作样式前缀、本身不定义图标的 Font Awesome 类名。 */
const PREFIX_CLASSES = new Set(["fa-solid", "fa-regular", "fa-brands", "fa-classic"]);

/** 需要生成的字体子集。字体族名刻意不再使用 OFL 保留名 "Font Awesome"。 */
const FONT_FAMILIES = {
  solid: {
    source: "fa-solid-900.woff2",
    output: "fa-solid-subset.woff2",
    cssFamily: "Panel Icons Solid",
    fullName: "Panel Icons Solid",
    psName: "PanelIconsSolid",
    cffWeight: "Solid",
    weight: 900,
  },
  brands: {
    source: "fa-brands-400.woff2",
    output: "fa-brands-subset.woff2",
    cssFamily: "Panel Icons Brands",
    fullName: "Panel Icons Brands",
    psName: "PanelIconsBrands",
    cffWeight: "Regular",
    weight: 400,
  },
};

const ICON_RULE_RE =
  /^\.(fa-[a-z0-9-]+)\s*\{\s*--fa:\s*"((?:[^"\\]|\\.)*)"\s*;\s*\}/gm;

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

const toPosix = (file) => relative(ROOT, file).split(sep).join("/");
const formatUnicode = (cp) => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

/** 按 CSS 语法解码 `--fa` 的字符串值（十六进制转义、反斜杠转义、普通字符）。 */
function decodeCssString(raw) {
  let value = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      value += ch;
      continue;
    }
    const hex = /^[0-9a-fA-F]{1,6}/.exec(raw.slice(i + 1));
    if (hex) {
      const cp = Number.parseInt(hex[0], 16);
      if (cp > 0x10ffff) throw new Error(`非法码点转义：\\${hex[0]}`);
      value += String.fromCodePoint(cp);
      i += hex[0].length;
      if (/\s/.test(raw[i + 1] ?? "")) i += 1; // 十六进制转义后的单个空白是终止符
    } else {
      i += 1;
      if (i >= raw.length) throw new Error(`不完整的 CSS 转义：${raw}`);
      value += raw[i];
    }
  }
  return value;
}

function describeIconValue(raw, label) {
  const value = decodeCssString(raw);
  const cps = [...value].map((ch) => ch.codePointAt(0));
  if (cps.length !== 1) {
    throw new Error(`${label} 的 --fa 值应只含 1 个码点，实际为 ${cps.length} 个：${raw}`);
  }
  return {
    raw,
    codePoint: cps[0],
    hex: cps[0].toString(16).toUpperCase().padStart(4, "0"),
  };
}

function parseResultLine(stdout, marker) {
  const line = (stdout ?? "")
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith(marker));
  if (!line) throw new Error(`Python 输出中找不到 ${marker}`);
  return JSON.parse(line.slice(marker.length));
}

// ---------------------------------------------------------------------------
// 解析 Font Awesome 数据与源码
// ---------------------------------------------------------------------------

/** 解析 FA CSS 中的 `.fa-xxx { --fa: "..." }` 规则，返回 class → 码点信息。 */
function parseIconRules(css, label) {
  const map = new Map();
  let parsed = 0;
  for (const match of css.matchAll(ICON_RULE_RE)) {
    parsed += 1;
    const [, name, raw] = match;
    const info = describeIconValue(raw, `${label} .${name}`);
    const previous = map.get(name);
    if (previous && previous.codePoint !== info.codePoint) {
      throw new Error(`${label} 中 .fa-${name} 存在冲突定义`);
    }
    map.set(name, info);
  }
  const declared = (css.match(/--fa:\s*"/g) ?? []).length;
  if (declared !== parsed) {
    throw new Error(
      `${label} 中有 ${declared} 处 --fa 定义，但只解析出 ${parsed} 条，FA CSS 格式可能已变化`,
    );
  }
  return map;
}

async function readFaInfo() {
  const pkg = JSON.parse(await readFile(join(FA_DIR, "package.json"), "utf8"));
  const css = await readFile(join(FA_CSS_DIR, "fontawesome.css"), "utf8");
  const copyright =
    /Copyright \d{4} Fonticons, Inc\./.exec(css)?.[0] ??
    "Copyright Fonticons, Inc.";
  return { version: pkg.version, copyright };
}

async function walkSource(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walkSource(full)));
    else if (SCAN_EXTENSIONS.has(extname(entry.name))) files.push(full);
  }
  return files.sort();
}

async function scanSourceIcons() {
  const files = await walkSource(SRC_DIR);
  const occurrences = new Map();
  for (const file of files) {
    const text = await readFile(file, "utf8");
    // 前面不能是标识符/连字符的一部分，避免把 xxxfa-yyy 之类误当图标。
    for (const match of text.matchAll(/(?<![a-z0-9-])fa-[a-z0-9-]+/g)) {
      const token = match[0];
      if (!occurrences.has(token)) occurrences.set(token, new Set());
      occurrences.get(token).add(toPosix(file));
    }
  }
  const all = [...occurrences.keys()].sort();
  return {
    files,
    occurrences,
    prefixes: all.filter((token) => PREFIX_CLASSES.has(token)),
    iconTokens: all.filter((token) => !PREFIX_CLASSES.has(token)),
  };
}

async function analyze() {
  const [fa, solidCss, brandsCss, scan] = await Promise.all([
    readFaInfo(),
    readFile(join(FA_CSS_DIR, "fontawesome.css"), "utf8"),
    readFile(join(FA_CSS_DIR, "brands.css"), "utf8"),
    scanSourceIcons(),
  ]);
  const solidMap = parseIconRules(solidCss, "fontawesome.css");
  const brandsMap = parseIconRules(brandsCss, "brands.css");

  const used = { solid: new Map(), brands: new Map() };
  const unsupported = [];
  for (const token of scan.iconTokens) {
    const brand = brandsMap.get(token);
    const solid = solidMap.get(token);
    if (brand) used.brands.set(token, brand);
    else if (solid) used.solid.set(token, solid);
    else unsupported.push(token);
  }
  return { fa, scan, solidMap, brandsMap, used, unsupported };
}

// ---------------------------------------------------------------------------
// 生成 icons.css
// ---------------------------------------------------------------------------

function renderIconRules(entries) {
  return entries
    .map(([name, info]) => `.${name} {\n  --fa: "${info.raw}";\n}`)
    .join("\n\n");
}

function renderIconsCss({ fa, used, unsupported }) {
  const solid = FONT_FAMILIES.solid;
  const brands = FONT_FAMILIES.brands;
  const unsupportedNote = unsupported.length
    ? `\n * - 以下 token 未在 Font Awesome Free ${fa.version} 中定义，未生成规则（与使用全量 CSS 时表现一致）：${unsupported.join("、")}`
    : "";

  const header = `/*!
 * Font Awesome Free ${fa.version} 按需子集：solid ${used.solid.size} 个 / brands ${used.brands.size} 个图标
 * 来源: https://fontawesome.com — License: https://fontawesome.com/license/free
 * Icons: CC BY 4.0 · Fonts: SIL OFL 1.1 · Code: MIT — ${fa.copyright}
 *
 * 本文件由 scripts/build-icons.mjs 自动生成，请勿手工编辑：
 *   node scripts/build-icons.mjs           按 src 中实际用到的图标重新生成
 *   node scripts/build-icons.mjs --fonts   同时重新子集化字体（需要 Python + fonttools + brotli）
 *   node scripts/build-icons.mjs --check   校验图标覆盖、无多余图标、字体子集覆盖
 *
 * 说明：
 * - 图标类名与 Font Awesome 7 一致，仍使用 --fa 自定义属性 + ::before 的 content: var(--fa) 机制渲染。
 * - 已移除未使用的图标类与 FA 工具类（动画、尺寸、固定宽度、旋转等，当前源码均未使用）。
 * - 子集字体按 SIL OFL 1.1 保留字体名条款重命名为 "Panel Icons Solid" / "Panel Icons Brands"；
 *   完整许可证见 src/assets/fonts/FontAwesome-LICENSE.txt。${unsupportedNote}
 */`;

  // 基础规则来自 fontawesome.css / solid.css / brands.css，仅替换字体族名并指向子集字体。
  const fontsAndBase = `:root,
:host {
  --fa-family-classic: '${solid.cssFamily}';
  --fa-family-brands: '${brands.cssFamily}';
  --fa-font-solid: normal 900 1em/1 var(--fa-family-classic);
  --fa-font-brands: normal 400 1em/1 var(--fa-family-brands);
  --fa-style-family-classic: var(--fa-family-classic);
}

@font-face {
  font-family: "${solid.cssFamily}";
  font-style: normal;
  font-weight: ${solid.weight};
  font-display: block;
  src: url("../assets/fonts/${solid.output}") format("woff2");
}

@font-face {
  font-family: "${brands.cssFamily}";
  font-style: normal;
  font-weight: ${brands.weight};
  font-display: block;
  src: url("../assets/fonts/${brands.output}") format("woff2");
}

.fa-solid,
.fa-regular,
.fa-brands,
.fa-classic,
.fas,
.far,
.fab,
.fa {
  --_fa-family: var(--fa-family, var(--fa-style-family, '${solid.cssFamily}'));
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  display: var(--fa-display, inline-block);
  font-family: var(--_fa-family);
  font-feature-settings: normal;
  font-style: normal;
  font-synthesis: none;
  font-variant: normal;
  font-weight: var(--fa-style, 900);
  line-height: 1;
  text-align: center;
  text-rendering: auto;
  width: var(--fa-width, 1.25em);
}

:is(.fas,
.far,
.fab,
.fa-solid,
.fa-regular,
.fa-brands,
.fa-classic,
.fa)::before {
  content: var(--fa)/"";
}

@supports not (content: ""/"") {
  :is(.fas,
  .far,
  .fab,
  .fa-solid,
  .fa-regular,
  .fa-brands,
  .fa-classic,
  .fa)::before {
    content: var(--fa);
  }
}

.fas {
  --fa-family: var(--fa-family-classic);
  --fa-style: 900;
}

.fa-classic {
  --fa-family: var(--fa-family-classic);
}

.fa-solid {
  --fa-style: 900;
}

.fab,
.fa-brands,
.fa-classic.fa-brands {
  --fa-family: var(--fa-family-brands);
  --fa-style: 400;
}`;

  const sections = [header, fontsAndBase];
  if (used.solid.size > 0) {
    sections.push(
      `/* ---- 实际用到的图标：solid（${solid.cssFamily}，${used.solid.size} 个） ---- */\n\n${renderIconRules(
        [...used.solid.entries()].sort(([a], [b]) => a.localeCompare(b)),
      )}`,
    );
  }
  if (used.brands.size > 0) {
    sections.push(
      `/* ---- 实际用到的图标：brands（${brands.cssFamily}，${used.brands.size} 个） ---- */\n\n${renderIconRules(
        [...used.brands.entries()].sort(([a], [b]) => a.localeCompare(b)),
      )}`,
    );
  }
  return `${sections.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// 字体子集化（Python + fonttools）
// ---------------------------------------------------------------------------

const PY_SUBSET = `
import json, os, sys

try:
    from fontTools import subset
    from fontTools.ttLib import TTFont
except Exception as exc:
    print("FA_PY_MISSING: " + repr(exc))
    sys.exit(3)

spec = json.loads(os.environ["FA_ICON_SPEC"])
report = []
for job in spec["jobs"]:
    opts = subset.Options()
    opts.flavor = "woff2"
    opts.layout_features = []
    opts.hinting = False
    opts.desubroutinize = True
    opts.glyph_names = False
    opts.name_IDs = ["*"]
    opts.name_languages = ["*"]
    opts.name_legacy = False

    font = subset.load_font(job["source"], opts)
    subsetter = subset.Subsetter(options=opts)
    subsetter.populate(unicodes=job["codepoints"])
    subsetter.subset(font)

    # 重命名：OFL 1.1 规定修改版不得使用保留字体名 "Font Awesome"。
    for record in font["name"].names:
        replacement = job["names"].get(str(record.nameID))
        if replacement is not None:
            record.string = replacement.encode(record.getEncoding())

    cff = font["CFF "].cff
    cff.fontNames[0] = job["psName"]
    top = cff.topDictIndex[0]
    for attr, key in (("FullName", "fullName"), ("FamilyName", "familyName"), ("Weight", "cffWeight")):
        if hasattr(top, attr):
            setattr(top, attr, job[key])

    os.makedirs(os.path.dirname(job["output"]), exist_ok=True)
    subset.save_font(font, job["output"], opts)

    check = TTFont(job["output"])
    cmap = sorted(check.getBestCmap().keys())
    report.append({"family": job["family"], "glyphCount": len(check.getGlyphOrder()), "codepoints": cmap})

print("FA_RESULT:" + json.dumps(report))
`;

const PY_VERIFY = `
import json, os, sys

try:
    from fontTools.ttLib import TTFont
    from fontTools.pens.recordingPen import RecordingPen
except Exception as exc:
    print("FA_PY_MISSING: " + repr(exc))
    sys.exit(3)

def fail(payload):
    print("FA_VERIFY_FAIL:" + json.dumps(payload))
    sys.exit(4)

spec = json.loads(os.environ["FA_ICON_SPEC"])
result = []
for job in spec["jobs"]:
    required = set(job["codepoints"])
    original = TTFont(job["source"])
    font = TTFont(job["output"])
    original_cmap = original.getBestCmap()
    cmap = font.getBestCmap()
    missing = sorted(cp for cp in required if cp not in cmap)
    extra = sorted(cp for cp in cmap if cp not in required)
    if missing or extra:
        fail({"family": job["family"], "missing": [hex(cp) for cp in missing], "extra": [hex(cp) for cp in extra]})

    bad_names = []
    forbidden = ("font awesome", "fontawesome")
    for record in font["name"].names:
        if record.nameID in (1, 2, 4, 6, 16, 17):
            value = record.toUnicode()
            if any(token in value.lower() for token in forbidden):
                bad_names.append("nameID %d = %r" % (record.nameID, value))
    cff = font["CFF "].cff
    for name in list(cff.fontNames) + [getattr(cff.topDictIndex[0], attr, "") for attr in ("FullName", "FamilyName")]:
        if any(token in str(name).lower() for token in forbidden):
            bad_names.append("CFF name = %r" % (name,))
    if bad_names:
        fail({"family": job["family"], "badNames": bad_names})

    # 逐字形确认：子集字体的字宽与矢量轮廓必须与 FA 原字体完全一致。
    keys = sorted(required)
    original_glyphs = original.getGlyphSet()
    subset_glyphs = font.getGlyphSet()
    mismatched = []
    for cp in keys:
        original_name = original_cmap[cp]
        subset_name = cmap[cp]
        if original["hmtx"][original_name][0] != font["hmtx"][subset_name][0]:
            mismatched.append("U+%04X width" % cp)
            continue
        original_pen = RecordingPen()
        original_glyphs[original_name].draw(original_pen)
        subset_pen = RecordingPen()
        subset_glyphs[subset_name].draw(subset_pen)
        if original_pen.value != subset_pen.value:
            mismatched.append("U+%04X outline" % cp)
    if mismatched:
        fail({"family": job["family"], "mismatched": mismatched})

    result.append({
        "family": job["family"],
        "glyphCount": len(font.getGlyphOrder()),
        "cmapCount": len(cmap),
        "names": {str(r.nameID): r.toUnicode() for r in font["name"].names if r.platformID == 3 and r.nameID in (1, 4, 6, 16)},
    })

print("FA_VERIFY:" + json.dumps(result))
`;

function invokePython(script, jobs) {
  const python = process.env.PYTHON || "python";
  const result = spawnSync(python, ["-"], {
    input: script,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
      FA_ICON_SPEC: JSON.stringify({ jobs }),
    },
  });
  return { python, ...result };
}

function pythonInstallHint() {
  return [
    "需要 Python 的 fonttools 与 brotli 才能子集化/深度校验字体（不会写入项目依赖）：",
    '  python -m pip install --target "$env:TEMP/fa-slim-tools" fonttools brotli',
    '  $env:PYTHONPATH = "$env:TEMP/fa-slim-tools"',
    "也可用 `python -m pip install --user fonttools brotli` 安装到用户环境。",
  ].join("\n");
}

function getFontJobs(ctx) {
  return ["solid", "brands"].map((family) => {
    const meta = FONT_FAMILIES[family];
    const codepoints = [
      ...new Set([...ctx.used[family].values()].map((info) => info.codePoint)),
    ].sort((a, b) => a - b);
    return {
      family,
      source: join(FA_DIR, "webfonts", meta.source),
      output: join(FONTS_DIR, meta.output),
      codepoints,
      unicodes: codepoints.map(formatUnicode),
      names: {
        1: meta.cssFamily,
        2: "Regular",
        3: `${meta.fullName} subset (Font Awesome Free ${ctx.fa.version})`,
        4: meta.fullName,
        6: meta.psName,
        16: meta.cssFamily,
        17: "Regular",
      },
      psName: meta.psName,
      familyName: meta.cssFamily,
      fullName: meta.fullName,
      cffWeight: meta.cffWeight,
    };
  });
}

/** 调用 Python 校验字体；返回 {skipped, reason} 或 {skipped:false, data}。 */
function verifyFontsWithPython(jobs) {
  const verifyJobs = jobs.map((job) => ({
    family: job.family,
    source: job.source,
    output: job.output,
    codepoints: job.codepoints,
  }));
  const result = invokePython(PY_VERIFY, verifyJobs);
  if (result.error) {
    if (result.error.code === "ENOENT") {
      return { skipped: true, reason: `找不到 Python 可执行文件（${result.python}）` };
    }
    throw result.error;
  }
  const stdout = result.stdout ?? "";
  if (
    result.status === 3 ||
    stdout.includes("FA_PY_MISSING") ||
    (result.stderr ?? "").includes("No module named 'fontTools'")
  ) {
    return { skipped: true, reason: "未安装 fonttools / brotli" };
  }
  if (result.status !== 0) {
    const failLine = stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith("FA_VERIFY_FAIL:"));
    const detail = failLine
      ? failLine.slice("FA_VERIFY_FAIL:".length)
      : (result.stderr || stdout || "").trim();
    throw new Error(`字体子集校验失败：${detail}`);
  }
  return { skipped: false, data: parseResultLine(stdout, "FA_VERIFY:") };
}

async function subsetFonts(ctx) {
  const jobs = getFontJobs(ctx);
  await mkdir(FONTS_DIR, { recursive: true });

  const result = invokePython(PY_SUBSET, jobs);
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(`找不到 Python 可执行文件（${result.python}）。\n${pythonInstallHint()}`);
    }
    throw result.error;
  }
  const stdout = result.stdout ?? "";
  if (result.status !== 0) {
    if (stdout.includes("FA_PY_MISSING") || result.status === 3) {
      throw new Error(`字体子集化需要 fonttools 与 brotli。\n${pythonInstallHint()}`);
    }
    throw new Error(
      `字体子集化失败：\n${(result.stderr || stdout || "").trim() || `退出码 ${result.status}`}`,
    );
  }

  const report = parseResultLine(stdout, "FA_RESULT:");
  for (const job of jobs) {
    const item = report.find((entry) => entry.family === job.family);
    const expectedMap = job.unicodes.join(",");
    const actual = item ? item.codepoints.map(formatUnicode).join(",") : "";
    if (!item || actual !== expectedMap) {
      throw new Error(
        `字体子集化结果与预期码点不一致（${job.family}）：期望 ${expectedMap}，实际 ${actual || "无"}`,
      );
    }
  }

  const verification = verifyFontsWithPython(jobs);
  if (verification.skipped) throw new Error(verification.reason);

  const manifest = {
    generator: "scripts/build-icons.mjs --fonts",
    fontAwesomeVersion: ctx.fa.version,
    note: "Font Awesome Free 字体的按需子集；按 SIL OFL 1.1 保留字体名条款重命名，许可证见 FontAwesome-LICENSE.txt。",
    families: {},
  };

  const summary = [];
  for (const job of jobs) {
    const meta = FONT_FAMILIES[job.family];
    const bytes = await readFile(job.output);
    const verified = verification.data.find((entry) => entry.family === job.family);
    manifest.families[job.family] = {
      file: meta.output,
      source: meta.source,
      fontFamily: meta.cssFamily,
      fontWeight: meta.weight,
      bytes: bytes.byteLength,
      sha256: sha256(bytes),
      glyphCount: verified.glyphCount,
      cmapCount: verified.cmapCount,
      codepoints: job.unicodes,
    };
    summary.push(
      `  ${meta.output}: ${bytes.byteLength} B（${job.unicodes.length} 个码点 / ${verified.glyphCount} 个字形）`,
    );
  }

  await writeFile(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await copyFile(join(FA_DIR, "LICENSE.txt"), LICENSE_COPY);

  console.log(`[OK] 已子集化字体并写入 ${toPosix(FONTS_DIR)}/：`);
  console.log(summary.join("\n"));
  console.log(`[OK] 已更新字体清单 ${toPosix(MANIFEST)}，并复制字体许可证 ${toPosix(LICENSE_COPY)}`);
  console.log(
    `[OK] 字体校验：cmap 与图标集合完全一致（无缺失/无多余）；字体名已去除保留名；${jobs.reduce(
      (sum, job) => sum + job.codepoints.length,
      0,
    )} 个字形轮廓与字宽均与 FA ${ctx.fa.version} 原字体一致`,
  );
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

async function inspectFontArtifacts(ctx) {
  const problems = [];
  let manifest = null;
  try {
    manifest = JSON.parse(await readFile(MANIFEST, "utf8"));
  } catch {
    return { manifest: null, problems: ["缺少或无法解析字体清单 src/assets/fonts/fa-subsets.json"] };
  }
  if (manifest.fontAwesomeVersion !== ctx.fa.version) {
    problems.push(
      `字体清单基于 Font Awesome ${manifest.fontAwesomeVersion}，当前安装 ${ctx.fa.version}`,
    );
  }
  for (const job of getFontJobs(ctx)) {
    const meta = FONT_FAMILIES[job.family];
    const entry = manifest.families?.[job.family];
    const label = job.family;
    if (!entry) {
      problems.push(`${label}: 清单缺少该字体族`);
      continue;
    }
    const expectedCodepoints = job.unicodes;
    if (JSON.stringify(entry.codepoints) !== JSON.stringify(expectedCodepoints)) {
      const actual = new Set(entry.codepoints ?? []);
      const expected = new Set(expectedCodepoints);
      const extra = [...actual].filter((cp) => !expected.has(cp));
      const missing = [...expected].filter((cp) => !actual.has(cp));
      problems.push(
        `${label}: 字体码点与当前图标集合不一致` +
          `${missing.length ? `，缺少 ${missing.join(", ")}` : ""}` +
          `${extra.length ? `，多余 ${extra.join(", ")}` : ""}`,
      );
    }
    if (entry.file !== meta.output) problems.push(`${label}: 清单文件名 ${entry.file} ≠ ${meta.output}`);
    if (entry.fontFamily !== meta.cssFamily) {
      problems.push(`${label}: 清单字体族 ${entry.fontFamily} ≠ ${meta.cssFamily}`);
    }
    if (entry.fontWeight !== meta.weight) {
      problems.push(`${label}: 清单字重 ${entry.fontWeight} ≠ ${meta.weight}`);
    }
    if (entry.cmapCount !== expectedCodepoints.length) {
      problems.push(
        `${label}: 清单 cmapCount=${entry.cmapCount}，期望 ${expectedCodepoints.length}`,
      );
    }
    try {
      const buffer = await readFile(job.output);
      if (buffer.byteLength !== entry.bytes) {
        problems.push(`${label}: ${meta.output} 字节数 ${buffer.byteLength} ≠ 清单 ${entry.bytes}`);
      }
      if (sha256(buffer) !== entry.sha256) {
        problems.push(`${label}: ${meta.output} 的 SHA-256 与清单不一致`);
      }
    } catch {
      problems.push(`${label}: 缺少字体文件 ${toPosix(job.output)}`);
    }
    if (entry.glyphCount !== expectedCodepoints.length + 1) {
      problems.push(
        `${label}: 清单 glyphCount=${entry.glyphCount}，期望 ${expectedCodepoints.length + 1}（图标数 + .notdef）`,
      );
    }
  }
  return { manifest, problems };
}

async function runCheck(ctx) {
  let failed = false;
  let deepSkipped = false;
  const pass = (message) => console.log(`[OK] ${message}`);
  const fail = (message) => {
    failed = true;
    console.error(`[FAIL] ${message}`);
  };

  const expectedCss = renderIconsCss(ctx);
  const expectedIcons = new Map([...ctx.used.solid, ...ctx.used.brands]);

  if (!existsSync(ICONS_CSS)) {
    fail("src/styles/icons.css 不存在，请运行 node scripts/build-icons.mjs");
  } else {
    const actualCss = await readFile(ICONS_CSS, "utf8");
    let actualIcons = null;
    try {
      actualIcons = parseIconRules(actualCss, "icons.css");
    } catch (error) {
      fail(`icons.css 解析失败：${error.message}`);
    }
    if (actualIcons) {
      const missing = [...expectedIcons.keys()].filter((name) => !actualIcons.has(name));
      const unused = [...actualIcons.keys()].filter((name) => !expectedIcons.has(name));
      const wrong = [...expectedIcons.entries()]
        .filter(([name, info]) => actualIcons.has(name) && actualIcons.get(name).codePoint !== info.codePoint)
        .map(([name, info]) => `${name}（期望 \\${info.hex}，实际 \\${actualIcons.get(name).hex}）`);

      if (missing.length) fail(`icons.css 缺少已用图标类：${missing.join(" ")}`);
      if (unused.length) fail(`icons.css 含未使用的图标类：${unused.join(" ")}`);
      if (wrong.length) fail(`icons.css 中码点与 FA 定义不一致：${wrong.join("；")}`);

      if (!missing.length && !unused.length && !wrong.length) {
        pass(
          `图标覆盖：${ctx.used.solid.size} 个 solid + ${ctx.used.brands.size} 个 brands 均命中，无缺失；CSS 中没有未使用的图标类`,
        );
        const hasContentRule = actualCss.includes('content: var(--fa)/"";');
        const hasFallback = actualCss.includes("content: var(--fa);");
        if (hasContentRule && hasFallback) {
          pass("渲染链路：每个图标类的 --fa 码点均由基础 ::before 的 content: var(--fa) 规则输出");
        } else {
          fail("icons.css 缺少 FA7 的基础 ::before content: var(--fa) 规则或其 @supports 回退");
        }
        if (actualCss !== expectedCss) {
          fail("icons.css 与生成结果不一致（基础规则/注释被手工修改），请运行 node scripts/build-icons.mjs 重新生成");
        } else {
          pass("icons.css 与生成器输出逐字节一致（无手工漂移）");
        }
      }
    }
  }

  const artifacts = await inspectFontArtifacts(ctx);
  if (artifacts.problems.length) {
    for (const problem of artifacts.problems) fail(`字体子集：${problem}`);
    console.error("       请运行：node scripts/build-icons.mjs --fonts");
  } else {
    const summary = ["solid", "brands"]
      .map((family) => {
        const entry = artifacts.manifest.families[family];
        return `${family} ${entry.bytes} B / ${entry.codepoints.length} 码点`;
      })
      .join("，");
    pass(`字体清单与文件哈希一致：${summary}`);
  }

  // 深度校验：真实解析 WOFF2 的 cmap、名称表与每个字形轮廓。
  const jobs = getFontJobs(ctx);
  try {
    const verification = verifyFontsWithPython(jobs);
    if (verification.skipped) {
      deepSkipped = true;
      console.warn(
        `[WARN] ${verification.reason}，跳过字体 cmap / 名称 / 轮廓深度校验（仅完成上面的清单与哈希校验）。`,
      );
      console.warn(pythonInstallHint());
    } else {
      const details = verification.data
        .map(
          (entry) =>
            `${entry.family}: cmap ${entry.cmapCount}/${entry.cmapCount}、glyph ${entry.glyphCount}、family "${entry.names["1"]}"`,
        )
        .join("；");
      pass(`字体深度校验：cmap 与已用码点完全一致（无缺失/无多余）；名称已重命名；字形轮廓与字宽同 FA 原字体一致（${details}）`);
    }
  } catch (error) {
    fail(error.message);
  }

  if (!failed) {
    console.log(
      deepSkipped
        ? "\n校验通过（字体 cmap / 轮廓深度校验已跳过：未安装 fonttools / brotli）。"
        : "\n全部校验通过。",
    );
  } else {
    console.error("\n校验未通过，请按上面的提示修复。");
    process.exitCode = 1;
  }
  return !failed;
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function printHelp() {
  console.log(`FontAwesome 按需子集工具

  node scripts/build-icons.mjs            扫描 src → 生成 src/styles/icons.css
  node scripts/build-icons.mjs --fonts    生成 CSS，并子集化 src/assets/fonts/ 下的字体
  node scripts/build-icons.mjs --check    只读校验图标覆盖、无多余图标、字体子集覆盖

新增或修改图标后：
  1. node scripts/build-icons.mjs --fonts   （需要 Python + fonttools + brotli，见下）
  2. node scripts/build-icons.mjs --check
  3. pnpm typecheck && pnpm test && pnpm build

字体工具安装（不写入 package.json）：
  python -m pip install --target "$env:TEMP/fa-slim-tools" fonttools brotli
  $env:PYTHONPATH = "$env:TEMP/fa-slim-tools"
  可用 PYTHON 环境变量指定 Python 解释器。`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    return;
  }
  const known = new Set(["--fonts", "--check"]);
  for (const arg of args) {
    if (!known.has(arg)) throw new Error(`未知参数：${arg}（使用 --help 查看用法）`);
  }
  const regenerateFonts = args.includes("--fonts");
  const checkOnly = args.includes("--check");
  if (regenerateFonts && checkOnly) {
    throw new Error("--fonts 与 --check 不能同时使用：先运行 --fonts，再运行 --check");
  }

  const ctx = await analyze();
  console.log(
    `[信息] 扫描 ${ctx.scan.files.length} 个源码文件：${ctx.scan.iconTokens.length + ctx.scan.prefixes.length} 个 fa-* token = ` +
      `${ctx.scan.prefixes.length} 个样式前缀（${ctx.scan.prefixes.join(" ")}）+ ${ctx.scan.iconTokens.length} 个图标类`,
  );
  console.log(
    `[信息] 已解析 Font Awesome Free ${ctx.fa.version}：solid ${ctx.used.solid.size} 个 / brands ${ctx.used.brands.size} 个图标`,
  );
  if (ctx.unsupported.length > 0) {
    console.warn(
      `[WARN] 以下 token 在 Font Awesome Free ${ctx.fa.version} 中没有定义，已忽略（与引入全量 CSS 时表现一致，瘦身前同样不渲染）：${ctx.unsupported.join(" ")}`,
    );
  }

  if (checkOnly) {
    await runCheck(ctx);
    return;
  }

  const css = renderIconsCss(ctx);
  await writeFile(ICONS_CSS, css, "utf8");
  console.log(`[OK] 已生成 ${toPosix(ICONS_CSS)}（${Buffer.byteLength(css, "utf8")} B）`);

  if (regenerateFonts) {
    await subsetFonts(ctx);
    return;
  }

  const artifacts = await inspectFontArtifacts(ctx);
  if (artifacts.problems.length > 0) {
    console.log(
      "[提示] 字体子集与当前图标集合不同步（或尚未生成），请运行：node scripts/build-icons.mjs --fonts",
    );
  } else {
    console.log("[提示] 字体子集清单与当前图标集合一致；可运行 node scripts/build-icons.mjs --check 做完整校验。");
  }
}

main().catch((error) => {
  console.error(`[FAIL] ${error.message}`);
  process.exitCode = 1;
});
