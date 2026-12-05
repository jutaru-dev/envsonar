// @ts-check
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
import { PROFILES } from "./profiles.js";

/**
 * @typedef {{ optional?: boolean, ci?: boolean }} Flags
 *   optional — the code has a fallback value; ci — the name is matched case-insensitively (.NET config, pydantic)
 * @typedef {{ file: string, line: number } & Flags} Usage
 * @typedef {{ key: string, line: number } & Flags} Found
 * @typedef {{ file: string, line: number, expr: string }} DynamicRead
 * @typedef {{ source: string, keys: string[] }} Implicit
 * @typedef {{
 *   files: number,
 *   usages: Map<string, Usage[]>,
 *   sections: Map<string, Usage[]>,
 *   dynamic: DynamicRead[],
 *   provided: Map<string, { key: string, source: string }>,
 *   implicit: Implicit[],
 * }} ScanResult
 * @typedef {{
 *   add: (key: string, line: number, flags?: Flags) => void,
 *   section: (prefix: string, line: number) => void,
 *   dynamic: (expr: string, line: number) => void,
 *   provide: (key: string, source: string) => void,
 *   mark: (marker: string) => void,
 *   lineAt: (offset: number) => number,
 * }} Sink
 * @typedef {{ re: RegExp, call?: boolean, member?: boolean, optional?: boolean }} Pattern
 * @typedef {{ name: string, test: (file: string) => boolean, patterns: Pattern[], extra?: (text: string, sink: Sink, file: string) => void }} Language
 */

const K = String.raw`(?<key>[A-Za-z_][A-Za-z0-9_]*)`;
const Q = String.raw`(?<q>['"\x60])`;
const QS = String.raw`\k<q>`;
const JS_ENV = String.raw`(?:process\.env|import\.meta\.env|Bun\.env)`;
const NET_PATH = String.raw`(?<path>[A-Za-z_][\w.-]*(?::[\w.-]+)*)`;

/** @param {string} source */
const re = (source) => new RegExp(source, "g");
/** @param {...string} exts */
const byExt = (...exts) => (/** @type {string} */ file) => exts.includes(extname(file).toLowerCase());
/** @param {RegExp} pattern */
const byName = (pattern) => (/** @type {string} */ file) => pattern.test(basename(file));

/** a fallback right after a call: `getenv("X", 1)`, `GetEnvironmentVariable("X") ?? "a"`, `env::var("X").unwrap_or(..)`, `ENV.fetch("X") { }` */
const CALL_DEFAULT = /^\s*(?:,\s*[^\s)]|\)\s*(?:\?\?|\|\||or\b|\.unwrap_or|\.or\b|\{))/;
/** a fallback after a property read: `process.env.X ?? "a"`, `ENV["X"] || "a"` */
const MEMBER_DEFAULT = /^\s*(?:\?\?|\|\|)/;

/**
 * Reads through a local alias of the environment: `const env = process.env; env.KEY`, `env = dict(os.environ); env.get("KEY")`.
 *
 * @param {string} text
 * @param {string} alias
 * @param {Sink} sink
 * @param {"js" | "py"} lang
 */
function readsVia(text, alias, sink, lang) {
  const n = alias.replace(/\$/g, "\\$");
  /** @type {Pattern[]} */
  const patterns = [
    { re: re(String.raw`(?<![\w$.])${n}\[\s*${Q}${K}${QS}\s*\]`), member: true },
    { re: re(String.raw`(?<![\w$.])${n}\.(?:get|setdefault|pop)\(\s*${Q}${K}${QS}`), call: true },
  ];
  if (lang === "js") patterns.push({ re: re(String.raw`(?<![\w$.])${n}\.${K}\b(?!\s*\()`), member: true });
  applyPatterns(text, patterns, sink);
}

/** @param {string} text @param {Sink} sink */
function jsExtra(text, sink) {
  // const { A, B: alias, C = "x" } = process.env
  for (const m of text.matchAll(re(String.raw`\{([^{}]*)\}\s*=\s*${JS_ENV}\b`))) {
    const line = sink.lineAt(m.index ?? 0);
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/[:=\s]/)[0];
      if (/^[A-Za-z_]\w*$/.test(name)) sink.add(name, line, { optional: part.includes("=") });
    }
  }

  const aliases = [...text.matchAll(re(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${JS_ENV}\s*(?=[;\n]|$)`))].map((m) => m[1]);

  // SvelteKit: import { PUBLIC_API } from "$env/static/public"; import { env } from "$env/dynamic/private"
  for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]\$env\/(static|dynamic)\/(?:public|private)['"]/g)) {
    const line = sink.lineAt(m.index ?? 0);
    for (const part of m[1].split(",")) {
      const [name, , local] = part.trim().split(/\s+/);
      if (m[2] === "dynamic" && name === "env") aliases.push(local ?? "env");
      else if (name && /^[A-Za-z_]\w*$/.test(name)) sink.add(name, line);
    }
  }
  for (const alias of aliases) readsVia(text, alias, sink, "js");

  for (const m of text.matchAll(re(String.raw`\b${JS_ENV}\[([^\]\n]{1,80})\]`))) {
    if (!/^\s*(['"`])[A-Za-z_]\w*\1\s*$/.test(m[1])) sink.dynamic(m[0], sink.lineAt(m.index ?? 0));
  }

  // envalid: cleanEnv(process.env, { PORT: port({ default: 3000 }) })
  if (/\bcleanEnv\s*\(/.test(text)) {
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*(?:str|num|bool|port|url|email|host|json)\s*\(([^()\n]*)/g)) {
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: /\bdefault\s*:/.test(m[2]) });
    }
  }
  // zod schemas parsed from the environment, and @t3-oss/env: createEnv({ server: { DATABASE_URL: z.string() } })
  if (/\bcreateEnv\s*\(|\b(?:safeParse|parse)\(\s*(?:process\.env|import\.meta\.env)\b/.test(text)) {
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*z\s*\.([^\n]*)/g)) {
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: /\.(?:default|optional)\(/.test(m[2]) });
    }
  }
}

/** @param {string} text @param {Sink} sink */
function pyExtra(text, sink) {
  for (const m of text.matchAll(/^[ \t]*([A-Za-z_]\w*)\s*=\s*(?:dict\(\s*)?(?:os\.)?environ\b(?:\.copy\(\))?\s*\)?[ \t]*(?:#.*)?$/gm)) {
    readsVia(text, m[1], sink, "py");
  }
  for (const m of text.matchAll(/\b(?:getenv|environ\.get)\(\s*[A-Za-z_][\w.]*\s*[,)]|\benviron\[\s*[A-Za-z_][\w.]*\s*\]/g)) {
    sink.dynamic(m[0].replace(/\s*,$/, ")"), sink.lineAt(m.index ?? 0));
  }
  pydanticSettings(text, sink);
}

/**
 * pydantic-settings: every field of a `BaseSettings` class is an environment variable,
 * named after the field (case-insensitive) with the class's `env_prefix`, unless it has an alias.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function pydanticSettings(text, sink) {
  if (!text.includes("BaseSettings")) return;
  const lines = text.split(/\r?\n/);
  const indentOf = (/** @type {string} */ l) => l.length - l.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    const head = /^([ \t]*)class\s+\w+\s*\(([^)]*)\)\s*:/.exec(lines[i]);
    if (!head || !/\bBaseSettings\b/.test(head[2])) continue;
    /** @type {[number, string][]} */
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      if (indentOf(l) <= head[1].length) break;
      body.push([j, l]);
    }
    if (!body.length) continue;
    const fieldIndent = indentOf(body[0][1]);
    const prefix = /env_prefix\s*[=:]\s*['"]([^'"]*)['"]/.exec(body.map(([, l]) => l).join("\n"))?.[1] ?? "";
    for (const [j, l] of body) {
      if (indentOf(l) !== fieldIndent) continue;
      const f = /^\s*([A-Za-z_]\w*)\s*:\s*([^=]*?)\s*(?:=\s*(.*))?$/.exec(l);
      if (!f || f[1] === "model_config" || f[1].startsWith("_") || /\bClassVar\b/.test(f[2])) continue;
      const value = f[3]?.trim();
      const alias = /\b(?:validation_)?alias\s*=\s*['"]([^'"]+)['"]/.exec(value ?? "")?.[1];
      const optional =
        value !== undefined &&
        (!value.startsWith("Field(") || /\bdefault(?:_factory)?\s*=/.test(value) || /^Field\(\s*(?![.)]|\w+\s*=)/.test(value));
      sink.add(alias ?? (prefix + f[1]).toUpperCase(), j + 1, { ci: true, optional });
    }
  }
}

/** @param {string} path */
const netKey = (path) => path.replace(/:/g, "__");

/**
 * .NET configuration: `config["Jwt:Key"]`, `GetValue<T>("Jwt:Key")`, `GetConnectionString("Db")` read the
 * environment variables `Jwt__Key` and `ConnectionStrings__Db`; `GetSection("Jwt")` binds everything under `Jwt__`.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function csExtra(text, sink) {
  /** @type {[RegExp, (m: RegExpMatchArray) => string][]} */
  const reads = [
    [re(String.raw`\b(?:[\w.]*[Cc]onfig\w*|Configuration)\s*\[\s*"${NET_PATH}"\s*\]`), (m) => netKey(m.groups?.path ?? "")],
    [re(String.raw`\.GetValue(?:<[^>()]+>)?\(\s*"${NET_PATH}"`), (m) => netKey(m.groups?.path ?? "")],
    [/\.GetConnectionString\(\s*"(?<name>[\w.-]+)"/g, (m) => `ConnectionStrings__${m.groups?.name}`],
  ];
  for (const [pattern, keyOf] of reads) {
    for (const m of text.matchAll(pattern)) {
      const end = (m.index ?? 0) + m[0].length;
      const after = text.slice(end, end + 40);
      sink.add(keyOf(m), sink.lineAt(m.index ?? 0), { ci: true, optional: CALL_DEFAULT.test(after) || MEMBER_DEFAULT.test(after) });
    }
  }
  for (const m of text.matchAll(re(String.raw`\.(?:GetSection|GetRequiredSection|BindConfiguration)\(\s*"${NET_PATH}"`))) {
    sink.section(`${netKey(m.groups?.path ?? "")}__`, sink.lineAt(m.index ?? 0));
  }
}

/** Struct tags of caarlos0/env and kelseyhightower/envconfig: `env:"PORT" envDefault:"3000"`. @param {string} text @param {Sink} sink */
function goExtra(text, sink) {
  for (const m of text.matchAll(/`([^`\n]*)`/g)) {
    const tag = /(?:^|\s)(?:env|envconfig):"([A-Za-z_][A-Za-z0-9_]*)/.exec(m[1]);
    if (tag) sink.add(tag[1], sink.lineAt(m.index ?? 0), { optional: /\b(?:envDefault|default):"/.test(m[1]) });
  }
}

/**
 * Compose files: `environment:` entries give the container a value, so the app needs no .env entry for them;
 * the images in use tell which variables are read implicitly (postgres reads POSTGRES_PASSWORD).
 *
 * @param {string} text
 * @param {Sink} sink
 * @param {string} file
 */
function composeExtra(text, sink, file) {
  sink.mark("compose");
  for (const m of text.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)) {
    const name = m[1].split("/").pop()?.split(/[:@]/)[0];
    if (name) sink.mark(`image:${name.toLowerCase()}`);
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)environment\s*:\s*(?:#.*)?$/.exec(lines[i]);
    if (!head) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      if (l.length - l.trimStart().length <= head[1].length) break;
      const entry = /^\s*-?\s*["']?([A-Za-z_][\w.]*)["']?\s*[:=]\s*\S/.exec(l);
      if (entry) sink.provide(entry[1], file);
    }
  }
}

/** @type {Language[]} */
export const LANGUAGES = [
  {
    name: "JavaScript / TypeScript",
    test: byExt(".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte", ".astro"),
    patterns: [
      { re: re(String.raw`\b${JS_ENV}\.${K}\b(?!\s*\()`), member: true },
      { re: re(String.raw`\b${JS_ENV}\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bDeno\.env\.get\(\s*${Q}${K}${QS}`), call: true },
    ],
    extra: jsExtra,
  },
  { name: "Vite index.html", test: byName(/^index\.html$/i), patterns: [{ re: /%(?<key>[A-Z][A-Z0-9_]*)%/g }] },
  {
    name: "Python",
    test: byExt(".py"),
    patterns: [
      { re: re(String.raw`\b(?:getenv|environ\.get|environ\.setdefault|environ\.pop)\(\s*${Q}${K}${QS}`), call: true },
      { re: re(String.raw`\benviron\[\s*${Q}${K}${QS}\s*\]`) },
    ],
    extra: pyExtra,
  },
  {
    name: "C# / .NET",
    test: byExt(".cs"),
    patterns: [{ re: re(String.raw`\bGetEnvironmentVariable\(\s*@?"${K}"`), call: true }],
    extra: csExtra,
  },
  {
    name: "PHP / Laravel",
    test: byExt(".php"),
    patterns: [
      { re: re(String.raw`(?<![\w$>:])(?:env|getenv)\(\s*${Q}${K}${QS}`), call: true },
      { re: re(String.raw`\$_ENV\[\s*${Q}${K}${QS}\s*\]`), member: true },
    ],
  },
  {
    name: "Go",
    test: byExt(".go"),
    patterns: [{ re: re(String.raw`\bos\.Getenv\(\s*"${K}"`) }, { re: re(String.raw`\bos\.LookupEnv\(\s*"${K}"`), optional: true }],
    extra: goExtra,
  },
  {
    name: "Ruby",
    test: byExt(".rb", ".rake"),
    patterns: [
      { re: re(String.raw`\bENV\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bENV\.fetch\(\s*${Q}${K}${QS}`), call: true },
    ],
  },
  {
    name: "Rust",
    test: byExt(".rs"),
    patterns: [
      { re: re(String.raw`\b(?:env|dotenvy?)::var(?:_os)?\(\s*"${K}"`), call: true },
      { re: re(String.raw`\benv!\(\s*"${K}"`) },
      { re: re(String.raw`\boption_env!\(\s*"${K}"`), optional: true },
    ],
  },
  {
    name: "Prisma",
    test: (file) => extname(file).toLowerCase() === ".prisma" || /^prisma\.config\.[cm]?[jt]s$/i.test(basename(file)),
    patterns: [{ re: re(String.raw`\benv\(\s*${Q}${K}${QS}\s*\)`) }],
  },
  {
    name: "Docker Compose",
    test: byName(/^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i),
    patterns: [{ re: /\$\{(?<key>[A-Za-z_][A-Za-z0-9_]*)(?:(?<def>:?[-?+])|(?=}))/g }, { re: /(?<![$\w])\$(?<key>[A-Za-z_][A-Za-z0-9_]*)/g }],
    extra: composeExtra,
  },
];

export const DEFAULT_IGNORE_DIRS = [
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit",
  ".vercel", ".netlify", ".turbo", ".cache", "coverage", "vendor", "bin", "obj", "target", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".idea", ".vscode", ".worktrees",
  ".claude", ".pnpm-store", ".yarn", ".expo", ".angular", ".gradle", "Pods", "DerivedData",
];

/** Keys set by the OS, runtimes and CI — nobody documents them in .env.example. */
export const DEFAULT_IGNORE_KEYS = [
  "NODE_ENV", "CI", "HOME", "PATH", "PWD", "USER", "USERNAME", "SHELL", "TERM", "TZ", "LANG", "HOSTNAME",
  "TMPDIR", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "MODE", "DEV", "PROD", "SSR", "BASE_URL",
  "GITHUB_*", "RUNNER_*", "VERCEL_*", "NETLIFY_*", "npm_*", "ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT",
];

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * @param {string[]} patterns exact names or prefixes ending with `*`
 * @returns {(key: string) => boolean}
 */
export function keyMatcher(patterns) {
  const exact = new Set(patterns.filter((p) => !p.endsWith("*")));
  const prefixes = patterns.filter((p) => p.endsWith("*")).map((p) => p.slice(0, -1));
  return (key) => exact.has(key) || prefixes.some((p) => key.startsWith(p));
}

/**
 * @param {string} text
 * @param {Pattern[]} patterns
 * @param {Sink} sink
 */
function applyPatterns(text, patterns, sink) {
  for (const p of patterns) {
    for (const m of text.matchAll(p.re)) {
      const key = m.groups?.key;
      if (!key) continue;
      const end = (m.index ?? 0) + m[0].length;
      const after = text.slice(end, end + 40);
      const def = m.groups?.def;
      const optional =
        Boolean(p.optional) || (def !== undefined && /^:?[-+]/.test(def)) || (p.call === true && CALL_DEFAULT.test(after)) || (p.member === true && MEMBER_DEFAULT.test(after));
      sink.add(key, sink.lineAt(m.index ?? 0), { optional });
    }
  }
}

/**
 * Everything envsonar learns from one file.
 *
 * @param {string} text
 * @param {string} file path used to pick the language
 */
export function extractFile(text, file) {
  /** @type {Map<string, Found>} */
  const found = new Map();
  /** @type {{ key: string, line: number }[]} */
  const sections = [];
  /** @type {{ expr: string, line: number }[]} */
  const dynamic = [];
  /** @type {{ key: string, source: string }[]} */
  const provided = [];
  /** @type {Set<string>} */
  const markers = new Set();
  const langs = LANGUAGES.filter((l) => l.test(file));
  if (langs.length) {
    /** @type {Sink} */
    const sink = {
      add(key, line, flags = {}) {
        const id = `${key}:${line}`;
        if (found.has(id)) return;
        found.set(id, { key, line, ...(flags.optional ? { optional: true } : {}), ...(flags.ci ? { ci: true } : {}) });
      },
      section: (key, line) => sections.push({ key, line }),
      dynamic: (expr, line) => dynamic.push({ expr, line }),
      provide: (key, source) => provided.push({ key, source }),
      mark: (marker) => markers.add(marker),
      lineAt: lineIndex(text),
    };
    for (const lang of langs) {
      applyPatterns(text, lang.patterns, sink);
      lang.extra?.(text, sink, file);
    }
  }
  return { found: [...found.values()].sort((a, b) => a.line - b.line), sections, dynamic, provided, markers };
}

/**
 * Every statically named environment variable read in one file.
 *
 * @param {string} text
 * @param {string} file used to pick the language
 * @returns {Found[]}
 */
export function extractKeys(text, file) {
  return extractFile(text, file).found;
}

/**
 * Walks `root`: collects every environment variable the code reads, plus what frameworks,
 * SDKs, compose files and appsettings.json provide or read on their own.
 *
 * @param {string} root
 * @param {{ ignoreDirs?: string[], ignoreKeys?: string[] }} [options]
 * @returns {ScanResult}
 */
export function scanProject(root, options = {}) {
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...gitignoredDirs(root), ...(options.ignoreDirs ?? [])]);
  const ignored = keyMatcher([...DEFAULT_IGNORE_KEYS, ...(options.ignoreKeys ?? [])]);
  /** @type {ScanResult} */
  const result = { files: 0, usages: new Map(), sections: new Map(), dynamic: [], provided: new Map(), implicit: [] };
  /** @type {Set<string>} */
  const markers = new Set();

  /** @param {Map<string, Usage[]>} map @param {string} key @param {Usage} usage */
  const push = (map, key, usage) => {
    const list = map.get(key) ?? [];
    if (!list.some((u) => u.file === usage.file && u.line === usage.line)) list.push(usage);
    map.set(key, list);
  };

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip it rather than fail the whole scan
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoreDirs.has(entry.name) && !existsSync(join(full, "pyvenv.cfg"))) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, full).split(sep).join("/");
      readManifest(entry.name, full, rel, markers, result.provided);
      if (entry.name.includes(".min.") || !LANGUAGES.some((l) => l.test(entry.name))) continue;
      if (statSync(full).size > MAX_FILE_BYTES) continue;
      result.files++;
      const r = extractFile(readFileSync(full, "utf8"), rel);
      for (const { key, line, ...flags } of r.found) if (!ignored(key)) push(result.usages, key, { file: rel, line, ...flags });
      for (const { key, line } of r.sections) push(result.sections, key, { file: rel, line });
      for (const { expr, line } of r.dynamic) result.dynamic.push({ file: rel, line, expr });
      for (const { key, source } of r.provided) result.provided.set(key.toLowerCase(), { key, source });
      for (const m of r.markers) markers.add(m);
    }
  };
  walk(root);

  const all = [...markers];
  for (const profile of PROFILES) {
    const hit = keyMatcher(profile.markers);
    if (all.some(hit)) result.implicit.push({ source: profile.source, keys: profile.keys });
  }
  return result;
}

/**
 * Dependency manifests tell which SDKs are in use; appsettings.json provides .NET config values.
 * A manifest that can't be parsed is skipped: it only refines the result.
 *
 * @param {string} name
 * @param {string} full
 * @param {string} rel
 * @param {Set<string>} markers
 * @param {Map<string, { key: string, source: string }>} provided
 */
function readManifest(name, full, rel, markers, provided) {
  const lower = name.toLowerCase();
  const isManifest =
    lower === "package.json" || lower === "composer.json" || lower === "pyproject.toml" || lower === "pipfile" ||
    /^requirements.*\.txt$/.test(lower) || /\.(?:cs|fs|vb)proj$/.test(lower) || /^appsettings(?:\.[\w-]+)?\.json$/.test(lower);
  if (!isManifest) return;
  let text;
  try {
    text = readFileSync(full, "utf8");
  } catch {
    return; // unreadable manifest: the code scan still works without it
  }
  if (lower === "package.json" || lower === "composer.json") {
    const json = parseJson(text);
    const kind = lower === "package.json" ? "npm" : "composer";
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "require", "require-dev"]) {
      for (const dep of Object.keys(json?.[field] ?? {})) markers.add(`${kind}:${dep}`);
    }
  } else if (/\.(?:cs|fs|vb)proj$/.test(lower)) {
    markers.add("dotnet");
    for (const m of text.matchAll(/<PackageReference\s+Include="([^"]+)"/g)) markers.add(`nuget:${m[1]}`);
  } else if (lower.startsWith("appsettings")) {
    /** @type {string[]} */
    const keys = [];
    flatten(parseJson(text.replace(/^\s*\/\/.*$/gm, "")), "", keys);
    for (const key of keys) provided.set(key.toLowerCase(), { key, source: rel });
  } else {
    for (const dep of pythonDeps(text)) markers.add(`py:${dep}`);
  }
}

/** @param {string} text @returns {any} */
function parseJson(text) {
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return null; // not valid JSON (or JSON with comments we can't strip): treat as empty
  }
}

/** @param {unknown} value @param {string} prefix @param {string[]} out */
function flatten(value, prefix, out) {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}__${k}` : k, out);
  } else if (prefix && value !== null && value !== "") {
    out.push(prefix);
  }
}

/** @param {string} text */
function pythonDeps(text) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const m of text.matchAll(/^[ \t]*([A-Za-z0-9][A-Za-z0-9._-]*)/gm)) names.add(m[1]);
  for (const m of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;@][^"']*)?["']/g)) names.add(m[1]);
  return [...names].map((n) => n.toLowerCase().replace(/[._]/g, "-"));
}

/**
 * Plain directory names listed in the root .gitignore (`dist/`, `/storage`); glob patterns are left alone.
 *
 * @param {string} root
 */
function gitignoredDirs(root) {
  let text;
  try {
    text = readFileSync(join(root, ".gitignore"), "utf8");
  } catch {
    return []; // no .gitignore
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^\//, "").replace(/\/$/, ""))
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("!") && /^[\w.-]+$/.test(l) && !l.startsWith(".env"));
}

/** @param {string} text */
function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (/** @type {number} */ offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}
