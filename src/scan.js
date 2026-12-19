// @ts-check
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { PROFILES } from "./profiles.js";

/**
 * @typedef {{ optional?: boolean, ci?: boolean, schema?: boolean }} Flags
 *   optional — the code has a fallback value; ci — the name is matched case-insensitively (.NET config, pydantic)
 * @typedef {{ file: string, line: number } & Flags} Usage
 * @typedef {{ key: string, line: number } & Flags} Found
 * @typedef {{ file: string, line: number, expr: string }} DynamicRead
 * @typedef {{ source: string, keys: string[] }} Implicit
 * @typedef {{ key: string, source: string, base: boolean }} Provided
 *   base — the value applies in every environment (appsettings.json, compose); false for appsettings.<Environment>.json
 * @typedef {{ cls: string, line: number, section?: string, sectionOf?: string }} Binding
 * @typedef {{ name: string, line: number, optional: boolean }} OptionProp
 * @typedef {{ props: OptionProp[], sectionName?: string }} OptionClass
 * @typedef {{
 *   files: number,
 *   usages: Map<string, Usage[]>,
 *   sections: Map<string, Usage[]>,
 *   dynamic: DynamicRead[],
 *   provided: Map<string, Provided>,
 *   implicit: Implicit[],
 *   testKeys: Set<string>,
 *   mentions: Set<string>,
 *   ignoreKeys: string[],
 *   workspaceKeys: Set<string>,
 *   workspaces: string[],
 *   skipped: SkippedFile[],
 * }} ScanResult
 * @typedef {{ file: string, reason: "unreadable" | "too big" }} SkippedFile
 *   a source file left out of the scan; the CLI says so, so a pass can't hide it
 *   workspaceKeys — keys read by the monorepo packages this app depends on (`@dub/email` reading SMTP_HOST):
 *   they make a documented key "used"; workspaces — those packages' directories, relative to the scanned root
 *   testKeys — keys read only by skipped test code: they make a documented key "used", never "undocumented"
 *   mentions — UPPER_SNAKE string literals in code, such as `oauth(Auth0Provider, "AUTH0_CLIENT_ID")` read through `process.env[name]`
 *   ignoreKeys — default and user ignore patterns: such keys are never reported
 * @typedef {{
 *   add: (key: string, line: number, flags?: Flags) => void,
 *   section: (prefix: string, line: number) => void,
 *   dynamic: (expr: string, line: number) => void,
 *   provide: (key: string, source: string, base?: boolean) => void,
 *   bind: (binding: Binding) => void,
 *   optionClass: (name: string, cls: OptionClass) => void,
 *   mark: (marker: string) => void,
 *   wrapper: (def: WrapperDef) => void,
 *   call: (call: KeyCall) => void,
 *   envExport: (name: string) => void,
 *   importDecl: (decl: ImportDecl) => void,
 *   lineAt: (offset: number) => number,
 * }} Sink
 * @typedef {{ local: string, imported: string, spec: string }} ImportDecl
 *   `import environment from "@server/utils/environment"` → { local: "environment", imported: "default", spec }
 * @typedef {{ name: string, direct: boolean, via: string[], defaultArg: boolean, line: number, endLine: number }} WrapperDef
 *   a function that reads the variable named by its first parameter: `env(key)`, `getConfigValue(key, fallback)`
 * @typedef {{ name: string, key: string, line: number, withArg: boolean, fallback: boolean, member?: boolean }} KeyCall
 *   a call whose first argument is an UPPER_SNAKE string literal; it's a read if `name` turns out to be a wrapper
 * @typedef {{ re: RegExp, call?: boolean, member?: boolean, optional?: boolean }} Pattern
 * @typedef {{ line: string[], block: [string, string][], quotes: string, multiline?: string, triple?: boolean, lineAfterSpace?: boolean, regex?: boolean }} CommentStyle
 * @typedef {{ name: string, test: (file: string) => boolean, comments?: CommentStyle, patterns: Pattern[], extra?: (text: string, sink: Sink, file: string) => void, mentions?: (text: string) => Iterable<string> }} Language
 */

const K = String.raw`(?<key>[A-Za-z_][A-Za-z0-9_]*)`;
const Q = String.raw`(?<q>['"\x60])`;
const QS = String.raw`\k<q>`;
/** a variable-style name: `${JWT_SECRET}` in Spring config is an env variable, `${app.name}` a property */
const UPPER_K = String.raw`(?<key>[A-Z][A-Z0-9_]*)`;
/** getenv and its variants in C and C++: std::getenv, secure_getenv, _wgetenv, Qt's qgetenv and qEnvironmentVariable */
const C_GETENV = String.raw`(?<![\w.>])(?:std::|::)?(?:secure_getenv|getenv|_wgetenv|qgetenv|qEnvironmentVariable(?:IsSet|IsEmpty)?)`;
/** a narrow or wide string literal prefix: "X", L"X", u8"X" */
const C_STR = String.raw`(?:L|u8|u|U)?"`;
const JS_ENV = String.raw`(?:process\??\.env|import\.meta\??\.env|Bun\.env)`;
/** what may follow the environment in `const env = process.env ?? {}` */
const JS_OR_EMPTY = String.raw`(?:\s*(?:\?\?|\|\|)\s*\{\s*\})?`;
const NET_PATH = String.raw`(?<path>[A-Za-z_][\w.-]*(?::[\w.-]+)*)`;

/** @param {string} source */
const re = (source) => new RegExp(source, "g");
/** @param {...string} exts */
const byExt = (...exts) => (/** @type {string} */ file) => exts.includes(extname(file).toLowerCase());
/** @param {RegExp} pattern */
const byName = (pattern) => (/** @type {string} */ file) => pattern.test(basename(file));

/** a fallback right after a call: `getenv("X", 1)`, `GetEnvironmentVariable("X") ?? "a"`, `env::var("X").unwrap_or(..)`, `ENV.fetch("X") { }`,
 * PHP and Kotlin `env('X') ?: 'a'` */
const CALL_DEFAULT = /^\s*(?:,\s*[^\s)]|\)\s*(?:\?\?|\?:|\|\||or\b|\.unwrap_or|\.or\b|\{))/;
/** a fallback after a property read: `process.env.X ?? "a"`, `ENV["X"] || "a"`, `$_ENV['X'] ?: 'a'` */
const MEMBER_DEFAULT = /^\s*(?:\?\?|\?:|\|\|)/;
/** a write, not a read: `process.env.X = "1"`, `os.environ["X"] += ...`, `process.env.X ??= ...` */
const ASSIGNMENT = /^\s*(?:=(?![=>])|[-+*%&|^]=|\/=|\?\?=|\|\|=|&&=|\+\+|--)/;
/** `delete process.env.X`, `del os.environ["X"]` */
const DELETION = /\b(?:delete|del)\s+(?:os\.)?$/;

/** method names too common to tie `this.name("X")` to a helper in another file */
const GENERIC_METHOD = /^(?:get|read|fetch|load|has|value|find|lookup|resolve|require)$/;

/** @type {Record<string, CommentStyle>} */
export const COMMENT_STYLES = {
  c: { line: ["//"], block: [["/*", "*/"]], quotes: "'\"`", multiline: "`" },
  js: { line: ["//"], block: [["/*", "*/"]], quotes: "'\"`", multiline: "`", regex: true },
  rust: { line: ["//"], block: [["/*", "*/"]], quotes: '"' },
  cpp: { line: ["//"], block: [["/*", "*/"]], quotes: "'\"" },
  python: { line: ["#"], block: [], quotes: "'\"", triple: true },
  ruby: { line: ["#"], block: [], quotes: "'\"" },
  php: { line: ["//", "#"], block: [["/*", "*/"]], quotes: "'\"" },
  yaml: { line: ["#"], block: [], quotes: "'\"", lineAfterSpace: true },
  html: { line: [], block: [["<!--", "-->"]], quotes: "" },
};

/**
 * Blanks out comments (and Python docstrings) so reads inside them don't count. Strings are kept, so
 * `"http://x"` isn't mistaken for a comment; newlines are kept, so line numbers don't move.
 *
 * @param {string} text
 * @param {CommentStyle} style
 */
export function stripComments(text, style) {
  const n = text.length;
  let out = "";
  let start = 0;
  let i = 0;
  const blank = (/** @type {number} */ from, /** @type {number} */ to) => {
    out += text.slice(start, from) + text.slice(from, to).replace(/[^\n]/g, " ");
    start = to;
  };
  scan: while (i < n) {
    const ch = text[i];
    if (style.triple && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const end = text.indexOf(text.slice(i, i + 3), i + 3);
      const to = end < 0 ? n : end + 3;
      blank(i, to);
      i = to;
      continue;
    }
    if (style.quotes.includes(ch)) {
      const multi = style.multiline?.includes(ch);
      let j = i + 1;
      while (j < n && text[j] !== ch && (multi || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (style.regex && ch === "/" && text[i + 1] !== "/" && text[i + 1] !== "*" && regexMayStart(text, i)) {
      const end = regexEnd(text, i);
      if (end > 0) {
        i = end;
        continue;
      }
    }
    for (const open of style.line) {
      if (text.startsWith(open, i) && (!style.lineAfterSpace || i === 0 || /\s/.test(text[i - 1]))) {
        const end = text.indexOf("\n", i);
        const to = end < 0 ? n : end;
        blank(i, to);
        i = to;
        continue scan;
      }
    }
    for (const [open, close] of style.block) {
      if (text.startsWith(open, i)) {
        const end = text.indexOf(close, i + open.length);
        const to = end < 0 ? n : end + close.length;
        blank(i, to);
        i = to;
        continue scan;
      }
    }
    i++;
  }
  return out + text.slice(start);
}

/**
 * Whether a `/` at `at` opens a JS regex literal rather than dividing: it does after an operator, an opening
 * bracket or a keyword like `return`, not after a name, a number or a closing bracket.
 *
 * @param {string} text
 * @param {number} at
 */
function regexMayStart(text, at) {
  let j = at - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  if (j < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(text[j])) return true;
  const word = /[A-Za-z_$]+$/.exec(text.slice(Math.max(0, j - 11), j + 1))?.[0];
  return word !== undefined && /^(?:return|typeof|case|in|of|delete|void|throw|new|yield|await|instanceof|else|do)$/.test(word);
}

/**
 * The offset just past a regex literal that opens at `at`, or -1 if it doesn't close on the same line within 500 characters.
 *
 * @param {string} text
 * @param {number} at
 */
function regexEnd(text, at) {
  let inClass = false;
  // bounded: a minified line of `(/(/(/` would otherwise rescan to its end from every slash
  for (let j = at + 1, end = Math.min(text.length, at + 500); j < end && text[j] !== "\n"; j++) {
    const ch = text[j];
    if (ch === "\\") j++;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return j + 1;
  }
  return -1;
}

/**
 * The expression that starts at `from` and runs to the next top-level `,` or `;`, the closing bracket or the next declaration:
 * `z.coerce\n  .number()\n  .default(3000)` as one piece, however a formatter wrapped it.
 *
 * @param {string} text
 * @param {number} from
 */
function expressionAt(text, from) {
  let depth = 0;
  const limit = Math.min(text.length, from + 2000);
  for (let i = from; i < limit; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return text.slice(from, i);
      depth--;
    } else if (depth === 0 && (ch === "," || ch === ";")) return text.slice(from, i);
    else if (depth === 0 && ch === "\n" && /^\n[ \t]*(?:export|const|let|var|function|type|interface|class)\b/.test(text.slice(i, i + 80))) return text.slice(from, i);
  }
  return text.slice(from, limit);
}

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
  if (lang === "js") patterns.push({ re: re(String.raw`(?<![\w$.])${n}\??\.${K}\b(?!\s*\()`), member: true });
  // a short alias such as `env` also shows up in strings: "env.ts" is not a read of `ts`
  const strings = lang === "js" ? stringRanges(text) : [];
  applyPatterns(text, patterns, sink, (at) => strings.some(([a, b]) => a <= at && at < b));
}

/**
 * Ranges of JS string literal contents; `${...}` inside a template literal is code, so it's left out.
 *
 * @param {string} text
 * @returns {[number, number][]}
 */
function stringRanges(text) {
  /** @type {[number, number][]} */
  const ranges = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "'" && ch !== '"' && ch !== "`") continue;
    let start = i + 1;
    let j = start;
    while (j < text.length && text[j] !== ch && (ch === "`" || text[j] !== "\n")) {
      if (text[j] === "\\") j += 2;
      else if (ch === "`" && text.startsWith("${", j)) {
        ranges.push([start, j]);
        j = matching(text, j + 1, "{", "}") + 1;
        start = j;
      } else j++;
    }
    ranges.push([start, j]);
    i = j;
  }
  return ranges;
}

/** @param {string} text @param {Sink} sink */
function jsExtra(text, sink) {
  // const { A, B: alias, C = "x" } = process.env ?? {}
  for (const m of text.matchAll(re(String.raw`\{([^{}]*)\}\s*=\s*${JS_ENV}${JS_OR_EMPTY}\s*(?=[;\n)]|$)`))) {
    const line = sink.lineAt(m.index ?? 0);
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/[:=\s]/)[0];
      if (/^[A-Za-z_]\w*$/.test(name)) sink.add(name, line, { optional: part.includes("=") });
    }
  }

  const aliases = [...text.matchAll(re(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${JS_ENV}${JS_OR_EMPTY}\s*(?=[;\n]|$)`))].map((m) => m[1]);
  // a parameter that holds the environment: `(env: NodeJS.ProcessEnv = process.env)`, `(env = process.env)`
  const params = new Set(
    [
      ...text.matchAll(/[(,]\s*([A-Za-z_$][\w$]*)\??\s*:\s*(?:NodeJS\s*\.\s*)?ProcessEnv\b/g),
      ...text.matchAll(re(String.raw`[(,]\s*([A-Za-z_$][\w$]*)\s*(?::[^=,(){}]{1,80})?=\s*${JS_ENV}\s*(?=[,)])`)),
    ].map((m) => m[1]),
  );

  // SvelteKit: import { PUBLIC_API } from "$env/static/public"; import { env } from "$env/dynamic/private"
  for (const m of text.matchAll(/import\s*\{([^{}]*)\}\s*from\s*['"]\$env\/(static|dynamic)\/(?:public|private)['"]/g)) {
    const line = sink.lineAt(m.index ?? 0);
    for (const part of m[1].split(",")) {
      const [name, , local] = part.trim().split(/\s+/);
      if (m[2] === "dynamic" && name === "env") aliases.push(local ?? "env");
      else if (name && /^[A-Za-z_]\w*$/.test(name)) sink.add(name, line);
    }
  }
  for (const alias of aliases) readsVia(text, alias, sink, "js");
  // the name may mean something else outside that function, so only UPPER_SNAKE members count; and as optional: such
  // functions mostly probe (`if (env.K_SERVICE)`), and a caller may pass another object
  /** @type {Sink} */
  const upperOnly = { ...sink, add: (key, line, flags) => void (/^[A-Z][A-Z0-9_]*$/.test(key) && sink.add(key, line, { ...flags, optional: true })) };
  for (const param of params) if (!aliases.includes(param)) readsVia(text, param, upperOnly, "js");

  // a module that hands out the environment, read elsewhere through its import:
  // `export default withFileSecrets(process.env)`, `module.exports = process.env`, `export const env = process.env`
  const envValue = String.raw`(?:[A-Za-z_$][\w$]*\(\s*)?${JS_ENV}\b(?!\s*\??\.|\s*\[)`;
  if (re(String.raw`\bexport\s+default\s+${envValue}|\bmodule\.exports\s*=\s*${envValue}`).test(text)) sink.envExport("default");
  for (const m of text.matchAll(re(String.raw`\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${envValue}`))) sink.envExport(m[1]);
  for (const m of text.matchAll(/\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*;?[ \t]*$/gm)) if (aliases.includes(m[1])) sink.envExport("default");
  // imports of local modules, resolved against those exports once every file is scanned
  /** @param {string} list @param {string} spec */
  const named = (list, spec) => {
    for (const part of list.split(",")) {
      const [imported, , local] = part.trim().replace(/^type\s+/, "").split(/\s+/);
      if (imported && /^[A-Za-z_$][\w$]*$/.test(imported)) sink.importDecl({ local: local ?? imported, imported, spec });
    }
  };
  for (const m of text.matchAll(/\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^{}]*)\})?\s*from\s*['"]([^'"\n]+)['"]/g)) {
    if (m[1] !== "type") sink.importDecl({ local: m[1], imported: "default", spec: m[3] });
    if (m[2]) named(m[2], m[3]);
  }
  for (const m of text.matchAll(/\bimport\s*\{([^{}]*)\}\s*from\s*['"]([^'"\n]+)['"]/g)) named(m[1], m[2]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"\n]+)['"]\s*\)/g)) {
    sink.importDecl({ local: m[1], imported: "default", spec: m[2] });
  }

  for (const m of text.matchAll(re(String.raw`\b${JS_ENV}(?:\?\.)?\[([^\]\n]{1,80})\]`))) {
    if (!/^\s*(['"`])[A-Za-z_]\w*\1\s*$/.test(m[1])) sink.dynamic(m[0], sink.lineAt(m.index ?? 0));
  }

  // NestJS: this.configService.get<string>("SMTP_HOST", "localhost"), configService.getOrThrow("JWT_SECRET")
  for (const m of text.matchAll(/\b\w*[cC]onfigService\s*\??\.\s*(get|getOrThrow)\s*(?:<[^<>()]*>)?\(\s*(['"`])([A-Z][A-Z0-9_]+)\2\s*(,)?/g)) {
    const end = (m.index ?? 0) + m[0].length;
    const optional = (m[1] === "get" && Boolean(m[4])) || FALLBACK_AFTER.test(text.slice(end, end + 60));
    sink.add(m[3], sink.lineAt(m.index ?? 0), { optional });
  }
  wrappers(text, sink, "js");
  envClasses(text, sink);

  // envalid: cleanEnv(process.env, { PORT: port({ default: 3000 }) })
  if (/\bcleanEnv\s*\(/.test(text)) {
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*(?:str|num|bool|port|url|email|host|json)\s*\(/g)) {
      const expr = expressionAt(text, (m.index ?? 0) + m[0].length);
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: /\bdefault\s*:/.test(expr), schema: true });
    }
  }
  // zod schemas parsed from the environment, and @t3-oss/env: createEnv({ server: { DATABASE_URL: z.string() } })
  if (/\bcreateEnv\s*\(|\b(?:safeParse|parse)\(\s*(?:process\.env|import\.meta\.env)\b/.test(text)) {
    // `PORT: z.string()`, the same inside a helper, `PORT: zpStr(z.string())`, or a schema named above, `DEBUG: zodStrBool.default("false")`
    const z = String.raw`(?:[A-Za-z_$][\w$]*\(\s*){0,3}z\s*\.`;
    const fallback = /\.\s*(?:default|optional)\s*\(/;
    const startsWithZ = new RegExp(String.raw`^\s*${z}`);
    // `const env = schema.parse(process.env)` is the parsed result, not a schema
    const parsed = /^\s*[\w$]+\s*\.\s*(?:safeP|p)arse(?:Async)?\s*\(|\b(?:safeP|p)arse(?:Async)?\(\s*(?:\{\s*\.{3}\s*)?(?:process|import\.meta)\.env\b/;
    /** @type {Map<string, boolean>} schemas declared in this file → do they have a fallback of their own */
    const named = new Map();
    for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?=([A-Za-z_$][\w$]*))/g)) {
      const expr = expressionAt(text, (m.index ?? 0) + m[0].length);
      if ((named.has(m[2]) || startsWithZ.test(expr)) && !parsed.test(expr)) named.set(m[1], Boolean(named.get(m[2])) || fallback.test(expr));
    }
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*(?=([A-Za-z_$][\w$]*))/g)) {
      const expr = expressionAt(text, (m.index ?? 0) + m[0].length);
      if (!named.has(m[2]) && !startsWithZ.test(expr)) continue;
      // the schema decides: t3-env's `runtimeEnv: { PORT: process.env.PORT }` only passes the value through
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: Boolean(named.get(m[2])) || fallback.test(expr), schema: true });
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
  wrappers(text, sink, "py");
}

/**
 * class-validator env classes, the NestJS docs' `class EnvironmentVariables` or twenty's `class ConfigVariables`:
 * every UPPER_SNAKE field is a key, optional with `?`, a default value, `@IsOptional()` or `@ValidateIf()` (needed
 * only while a feature is on). Only classes named as env
 * config count, so `readonly MAX_RETRIES = 3` in a service class stays a constant.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function envClasses(text, sink) {
  for (const m of text.matchAll(/\bclass\s+(\w*(?:ConfigVariables|EnvironmentVariables|EnvVariables|EnvVars|EnvConfig|EnvSchema))\b[^{;]{0,200}\{/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const body = text.slice(open + 1, matching(text, open, "{", "}"));
    const indents = body.split("\n").filter((l) => l.trim()).map((l) => l.length - l.trimStart().length);
    if (!indents.length) continue;
    const member = Math.min(...indents);
    let prev = 0;
    for (const f of body.matchAll(/^([ \t]*)(?:(?:public|readonly|declare)\s+)*([A-Z][A-Z0-9_]*)\s*([?!])?\s*(?::[^=;\n]+)?(=|;|$)/gm)) {
      if (f[1].length !== member) continue;
      const decorators = body.slice(prev, f.index);
      prev = (f.index ?? 0) + f[0].length;
      const optional = f[3] === "?" || f[4] === "=" || /@(?:IsOptional|ValidateIf)\s*\(/.test(decorators);
      sink.add(f[2], sink.lineAt(open + 1 + (f.index ?? 0)), { optional, schema: true });
    }
  }
}

/** `)` then `?? x` / `|| x` / `or x`: the value read just before has a fallback */
const FALLBACK_AFTER = /^[^\n)]*\)\s*(?:\?\.\w+\(\)\s*)?(?:\?\?|\?:|\|\||or\b)/;
const JS_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "new", "await", "super", "constructor"]);

/**
 * Project helpers around the environment, so `env("SMTP_HOST")` or `this.getConfigValue("APP_SECRET", "x")` count as reads.
 * A helper is a function whose body reads the variable named by its first parameter: `process.env[key]`,
 * `configService.get(key)`, `os.getenv(key)`, or another helper (`requireEnv` calling `env`). Definitions and calls
 * usually sit in different files, so scanProject matches them up.
 *
 * @param {string} text
 * @param {Sink} sink
 * @param {"js" | "py"} lang
 */
function wrappers(text, sink, lang) {
  // signatures are length-bounded: an open-ended [^)]* tried from every line start is quadratic on big files
  const defs =
    lang === "js"
      ? [
          /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>()]{0,200}>)?\s*\(\s*([A-Za-z_$][\w$]*)([^)]{0,300})\)/g,
          /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]{1,200})?=\s*(?:async\s*)?(?:<[^>()]{0,200}>)?\s*\(\s*([A-Za-z_$][\w$]*)([^)]{0,300})\)\s*(?::[^=;{]{0,200}?)?=>/g,
          /^[ \t]*(?:(?:public|private|protected|static|async|override)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>()]{0,200}>)?\(\s*([A-Za-z_$][\w$]*)([^)]{0,300})\)\s*(?::\s*[^{;=]{1,200})?\{/gm,
        ]
      : [/^([ \t]*)def\s+([A-Za-z_]\w*)\s*\(\s*(?:self\s*,\s*|cls\s*,\s*)?([A-Za-z_]\w*)([^)]{0,300})\)[^:\n]*:/gm];
  // a helper around the environment mentions it somewhere: process.env, configService, getenv, settings
  const mayDefine = /env|config|setting/i.test(text);
  for (const pattern of mayDefine ? defs : []) {
    for (const m of text.matchAll(pattern)) {
      const [name, param, rest] = lang === "py" ? [m[2], m[3], m[4]] : [m[1], m[2], m[3]];
      if (JS_KEYWORDS.has(name)) continue;
      const start = (m.index ?? 0) + m[0].length;
      const body = lang === "py" ? pythonBlock(text, start, m[1].length) : jsBody(text, start);
      const P = param.replace(/\$/g, "\\$");
      // cheap check first: a helper passes its parameter on (`(key`) or indexes with it (`[key`)
      if (!new RegExp(String.raw`[([]\s*${P}\b`).test(body)) continue;
      const direct =
        lang === "js"
          ? new RegExp(String.raw`(?:process\s*\??\.\s*env|import\.meta\.env|Bun\.env)\s*\??\.?\s*\[\s*${P}\s*\]|Deno\.env\.get\(\s*${P}\b|[cC]onfig(?:Service)?\s*\??\.\s*(?:get|getOrThrow)\s*(?:<[^<>()]*>)?\(\s*${P}\b`).test(body)
          : new RegExp(String.raw`\b(?:getenv|environ\.get)\(\s*${P}\b|\benviron\[\s*${P}\s*\]`).test(body);
      const via = [...body.matchAll(new RegExp(String.raw`(?:\b(?:this|self)\.|(?<![\w$.]))([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(\s*${P}\b`, "g"))]
        .map((c) => c[1])
        .filter((n) => n !== name);
      if (!direct && !via.length) continue;
      const line = sink.lineAt(m.index ?? 0);
      sink.wrapper({ name, direct, via, defaultArg: /,\s*(?:default|fallback|def)\w*/i.test(rest), line, endLine: sink.lineAt(start + body.length) });
    }
  }
  const call =
    lang === "js"
      ? /(?:\bthis\.|(?<![\w$.]))([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\(\s*(['"`])([A-Z][A-Z0-9_]+)\2\s*(,)?/g
      : /(?:\bself\.|(?<![\w.]))([A-Za-z_]\w*)\(\s*(['"])([A-Z][A-Z0-9_]+)\2\s*(,)?/g;
  for (const m of text.matchAll(call)) {
    const end = (m.index ?? 0) + m[0].length;
    const member = /^(?:this|self)\./.test(m[0]);
    sink.call({ name: m[1], key: m[3], line: sink.lineAt(m.index ?? 0), withArg: Boolean(m[4]), fallback: FALLBACK_AFTER.test(text.slice(end - 1, end + 60)), ...(member ? { member } : {}) });
  }
}

/** A JS function body after its signature: `{ ... }`, or an arrow's expression up to the end of the statement. @param {string} text @param {number} from */
function jsBody(text, from) {
  const open = /^\s*/.exec(text.slice(from))?.[0].length ?? 0;
  if (text[from + open] === "{") return text.slice(from, matching(text, from + open, "{", "}") + 1);
  const stop = text.slice(from, from + 1000).search(/;|\n\s*\n/);
  return text.slice(from, stop < 0 ? from + 1000 : from + stop);
}

/** The indented block that follows a Python `def ...:`. @param {string} text @param {number} from @param {number} indent */
function pythonBlock(text, from, indent) {
  const lines = text.slice(from).split("\n");
  let length = lines[0].length + 1;
  for (const l of lines.slice(1)) {
    if (l.trim() && l.length - l.trimStart().length <= indent) break;
    length += l.length + 1;
  }
  return text.slice(from, from + length);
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
  // settings classes: BaseSettings itself, a settings class from this file, or an imported `...Config` / `...Settings` mixin
  const settings = new Set(["BaseSettings"]);
  for (let i = 0; i < lines.length; i++) {
    const head = /^([ \t]*)class\s+(\w+)\s*\(([^)]*)\)\s*:/.exec(lines[i]);
    const bases = head?.[3].split(",").map((b) => b.trim().split(/[.[\s]/).pop() ?? "") ?? [];
    if (!head || !bases.some((b) => settings.has(b) || /^\w+(?:Config|Settings)$/.test(b))) continue;
    settings.add(head[2]);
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
    // SettingsConfigDict(env_prefix="APP_"), dict(env_prefix=...), {"env_prefix": "APP_"}, class Config: env_prefix = ...
    const prefix = /env_prefix['"]?\s*[=:]\s*['"]([^'"]*)['"]/.exec(body.map(([, l]) => l).join("\n"))?.[1] ?? "";
    for (const [j, l] of body) {
      if (indentOf(l) !== fieldIndent) continue;
      const f = /^\s*([A-Za-z_]\w*)\s*:\s*([^=]*?)\s*(?:=\s*(.*))?$/.exec(l);
      if (!f || f[1] === "model_config" || f[1].startsWith("_") || /\bClassVar\b/.test(f[2])) continue;
      let value = f[3]?.trim();
      // Field( spread over several lines by a formatter: read on until the parentheses balance
      for (let k = j + 1; value !== undefined && k < lines.length && balance(value) > 0; k++) value = `${value} ${lines[k].trim()}`;
      // validation_alias=AliasChoices("EVENT_BUS_REDIS_URL", "PUBSUB_REDIS_URL"): the first name is the main one
      const alias = /\b(?:validation_)?alias\s*=\s*(?:AliasChoices\(\s*)?['"]([^'"]+)['"]/.exec(value ?? "")?.[1];
      const optional =
        value !== undefined &&
        (!value.startsWith("Field(") || /\bdefault(?:_factory)?\s*=/.test(value) || /^Field\(\s*(?=[^\s.)])(?!\w+\s*=)/.test(value));
      sink.add(alias ?? (prefix + f[1]).toUpperCase(), j + 1, { ci: true, optional });
    }
  }
}

/** @param {string} s */
const balance = (s) => (s.match(/\(/g)?.length ?? 0) - (s.match(/\)/g)?.length ?? 0);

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
    // starts at the last segment: `builder.Configuration[...]` matches at `Configuration`; `[\w.]*` rescanned a.b.c… chains from every dot
    [re(String.raw`\b(?:\w*[Cc]onfig\w*|Configuration)\s*\[\s*"${NET_PATH}"\s*\]`), (m) => netKey(m.groups?.path ?? "")],
    [re(String.raw`\.GetValue(?:<[^<>()]+>)?\(\s*"${NET_PATH}"`), (m) => netKey(m.groups?.path ?? "")],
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
  optionsPattern(text, sink);
}

/** @param {string} suffix */
const sectionArg = (suffix) => String.raw`(?:"(?<path${suffix}>[A-Za-z_][\w.:-]*)"|(?<owner${suffix}>\w+)\.SectionName)`;
/** non-nullable value types have a default (0, false) even without an initializer */
const VALUE_TYPE = /^(?:int|long|short|byte|bool|double|float|decimal|TimeSpan|DateTime|DateTimeOffset|Guid)$/;
const SIMPLE_TYPE = /^(?:string|String|int|long|short|byte|bool|double|float|decimal|TimeSpan|DateTime|DateTimeOffset|Guid|Uri)\??$/;
/** `= ""`, `= string.Empty`, `= null!` mean "must be configured", not a real default */
const PLACEHOLDER = /^(?:""|string\.Empty|String\.Empty|null!?|default!?)$/;
const OPTION_BINDINGS = [
  re(String.raw`\bConfigure<(?<cls>\w+)>\([^;]*?\bGet(?:Required)?Section\(\s*${sectionArg("")}\s*\)`),
  re(String.raw`\bGet(?:Required)?Section\(\s*${sectionArg("")}\s*\)\s*\.\s*Get<(?<cls>\w+)>`),
  re(String.raw`\bAddOptions(?:WithValidateOnStart)?<(?<cls>\w+)>\(\s*\)[^;]*?\.\s*(?:BindConfiguration\(\s*${sectionArg("")}|Bind\([^;]*?\bGet(?:Required)?Section\(\s*${sectionArg("2")})`),
];

/**
 * The options pattern: `Configure<JwtOptions>(config.GetSection("Jwt"))`, `GetSection("Jwt").Get<JwtOptions>()`,
 * `AddOptions<JwtOptions>().BindConfiguration("Jwt")` (or `AddOptionsWithValidateOnStart`) read every property of JwtOptions as `Jwt__<Property>`.
 * Bindings and classes usually live in different files; scanProject matches them up.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function optionsPattern(text, sink) {
  for (const pattern of OPTION_BINDINGS) {
    for (const m of text.matchAll(pattern)) {
      const g = m.groups ?? {};
      const path = g.path ?? g.path2;
      const line = sink.lineAt(m.index ?? 0);
      sink.bind(path ? { cls: g.cls, line, section: netKey(path) } : { cls: g.cls, line, sectionOf: g.owner ?? g.owner2 });
    }
  }
  /** @type {{ name: string, open: number, close: number, props: OptionProp[], sectionName?: string }[]} */
  const classes = [];
  for (const m of text.matchAll(/\b(?:class|record)\s+(\w+)/g)) {
    const begin = m.index ?? 0;
    let at = begin + m[0].length;
    /** @type {OptionProp[]} */
    const props = [];
    // positional records: record JwtOptions(string Key, int Ttl = 60)
    if (/^\s*\(/.test(text.slice(at, at + 40))) {
      const params = text.indexOf("(", at);
      const end = matching(text, params, "(", ")");
      for (const param of text.slice(params + 1, end).split(",")) {
        const pm = /^\s*(?:\[[^\]]*\]\s*)*([\w.?]+)\s+([A-Z]\w*)\s*(=\s*.+)?$/.exec(param.replace(/\s+/g, " "));
        if (pm && SIMPLE_TYPE.test(pm[1])) props.push({ name: pm[2], line: sink.lineAt(begin), optional: Boolean(pm[3]) || pm[1].endsWith("?") });
      }
      at = end + 1;
    }
    const brace = /[{;]/.exec(text.slice(at));
    const open = brace?.[0] === "{" ? at + brace.index : -1;
    const close = open >= 0 ? matching(text, open, "{", "}") : -1;
    classes.push({ name: m[1], open, close, props });
  }
  /** the innermost class whose body holds `pos` */
  const owner = (/** @type {number} */ pos) => {
    let best;
    for (const c of classes) if (c.open < pos && pos < c.close && (!best || c.open > best.open)) best = c;
    return best;
  };
  for (const m of text.matchAll(/\bpublic\s+(?<req>required\s+)?(?<type>[\w.?]+)\s+(?<name>[A-Z]\w*)\s*\{\s*get;\s*(?:set|init);\s*\}(?:\s*=\s*(?<init>[^;]+);)?/g)) {
    const g = m.groups ?? {};
    if (!SIMPLE_TYPE.test(g.type)) continue; // nested option classes and collections aren't followed
    const pos = m.index ?? 0;
    const cls = owner(pos);
    if (!cls) continue;
    const init = g.init?.trim();
    const required = Boolean(g.req) || /\bRequired\b/.test(attributesBefore(text, pos));
    const optional = !required && (g.type.endsWith("?") || VALUE_TYPE.test(g.type) || (init !== undefined && !PLACEHOLDER.test(init)));
    cls.props.push({ name: g.name, line: sink.lineAt(pos), optional });
  }
  for (const m of text.matchAll(/\bconst\s+string\s+SectionName\s*=\s*"([^"]+)"/g)) {
    const cls = owner(m.index ?? 0);
    if (cls) cls.sectionName = netKey(m[1]);
  }
  for (const c of classes) {
    if (c.props.length || c.sectionName) sink.optionClass(c.name, { props: c.props, ...(c.sectionName ? { sectionName: c.sectionName } : {}) });
  }
}

/**
 * The C# attributes right before `pos`: `[Required]\n[Range(1, 5)]\n`. Read backwards one `[...]` at a time:
 * a regex that tries `(?:\[[^\]]*\]\s*)*` at every `[` is quadratic on a run of brackets.
 *
 * @param {string} text
 * @param {number} pos
 */
function attributesBefore(text, pos) {
  let start = pos;
  let lineStart = Infinity; // the newline before the current line, found again only on moving up a line
  for (let i = pos; ; ) {
    while (i > 0 && /\s/.test(text[i - 1])) i--;
    if (text[i - 1] !== "]") break;
    if (i - 1 <= lineStart) lineStart = text.lastIndexOf("\n", i - 1);
    const open = text.lastIndexOf("[", i - 2);
    if (open < 0 || open < lineStart) break; // an attribute sits on one line
    start = i = open;
  }
  return text.slice(start, pos);
}

/**
 * Index of the bracket that closes the one at `from`, skipping quoted strings; the end of the text if unbalanced.
 *
 * @param {string} text
 * @param {number} from
 * @param {string} open
 * @param {string} close
 */
function matching(text, from, open, close) {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      i = j;
    } else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return i;
  }
  return text.length;
}

/**
 * A config library that reads every variable under a prefix: Viper `SetEnvPrefix("app")` + `AutomaticEnv()`,
 * the Rust config crate `Environment::with_prefix("APP")`. The keys aren't named in code, so documented
 * keys under the prefix count as used.
 *
 * @param {Sink} sink
 * @param {string} source
 * @param {string} prefix as written in code: `app`, `APP_`, `app.mail`
 */
function envPrefix(sink, source, prefix) {
  const upper = prefix.toUpperCase().replace(/[.-]/g, "_").replace(/_*$/, "_");
  sink.mark(`envprefix:${source}|${upper}`);
  // Spring drops dashes instead: my-app.mail → MYAPP_MAIL_
  if (prefix.includes("-")) sink.mark(`envprefix:${source}|${prefix.toUpperCase().replace(/-/g, "").replace(/\./g, "_").replace(/_*$/, "_")}`);
}

/**
 * Spring's relaxed binding: every property in application.yml / .properties can come from the environment,
 * spring.datasource.url from SPRING_DATASOURCE_URL. Returns those names for each property the file sets.
 *
 * @param {string} text
 * @returns {string[]}
 */
function springEnvNames(text) {
  /** @type {string[]} */
  const names = [];
  /** @type {[number, string][]} */
  const stack = [];
  /** @param {string} path */
  const add = (path) => {
    const p = path.replace(/\[(\d+)\]/g, ".$1").toUpperCase();
    names.push(p.replace(/[.-]/g, "_"), p.replace(/-/g, "").replace(/\./g, "_"));
  };
  for (const line of text.split("\n")) {
    const prop = /^[ \t]*([A-Za-z][\w.\-[\]]{0,200})[ \t]*=/.exec(line);
    if (prop) {
      add(prop[1]);
      continue;
    }
    const yaml = /^( *)([A-Za-z][\w.-]{0,200})[ \t]*:(?:[ \t]|$)/.exec(line);
    if (!yaml) continue;
    const indent = yaml[1].length;
    while (stack.length && stack[stack.length - 1][0] >= indent) stack.pop();
    stack.push([indent, yaml[2]]);
    add(stack.map((s) => s[1]).join("."));
  }
  return names;
}

/**
 * Spring `@ConfigurationProperties(prefix = "app.mail")`: APP_MAIL_HOST and the rest bind from the environment.
 * Only on a top-level class: Micronaut nests classes whose prefix ("retry", "service") is relative to the outer one.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function jvmExtra(text, sink) {
  for (const m of text.matchAll(/^@ConfigurationProperties\(\s*(?:(?:prefix|value)\s*=\s*)?"([\w.-]{1,100})"/gm)) {
    envPrefix(sink, "Spring @ConfigurationProperties", m[1]);
  }
}

/**
 * Struct tags of caarlos0/env and kelseyhightower/envconfig: `env:"PORT" envDefault:"3000"`; envconfig's
 * `Process("myapp", &cfg)` prefix; Viper's `BindEnv("key", "ENV_NAME")` and `SetEnvPrefix` + `AutomaticEnv`.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function goExtra(text, sink) {
  for (const m of text.matchAll(/`([^`\n]*)`/g)) {
    const tag = /(?:^|\s)(?:env|envconfig):"([A-Za-z_][A-Za-z0-9_]*)/.exec(m[1]);
    if (tag) sink.add(tag[1], sink.lineAt(m.index ?? 0), { optional: /\b(?:envDefault|default):"/.test(m[1]) });
  }
  for (const m of text.matchAll(/\benvconfig\.(?:Process|MustProcess)\(\s*"([\w-]{1,60})"/g)) envPrefix(sink, "envconfig", m[1]);
  // Viper: the explicit names of BindEnv("db.host", "DB_HOST", "DATABASE_HOST") are read when set; the config file covers the rest
  for (const m of text.matchAll(/\.BindEnv\(\s*"[^"\n]{1,100}"((?:\s*,\s*"[A-Za-z_][A-Za-z0-9_]*")+)\s*\)/g)) {
    for (const name of m[1].matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)) sink.add(name[1], sink.lineAt(m.index ?? 0), { optional: true });
  }
  if (!/\.AutomaticEnv\(\s*\)/.test(text)) return;
  const prefix = /\.SetEnvPrefix\(\s*"([\w-]{1,60})"\s*\)/.exec(text);
  if (prefix) envPrefix(sink, "Viper", prefix[1]);
  else for (const m of text.matchAll(/\bviper\.Get\w{0,20}\(\s*"([\w.-]{1,100})"/g)) sink.mark(`envkey:Viper|${m[1].toUpperCase().replace(/[.-]/g, "_")}`);
}

/**
 * Rust: clap arguments filled from the environment, `#[arg(long, env = "PORT", default_value_t = 8080)]`, optional
 * with a default or an `Option<…>`, `bool` or `Vec<…>` field; and a bare `var("X")` after `use std::env::var`.
 *
 * @param {string} text
 * @param {Sink} sink
 */
function rustExtra(text, sink) {
  // the config crate and Figment read every variable under a prefix: APP__DATABASE__URL, APP_PORT
  for (const m of text.matchAll(/\bEnvironment::with_prefix\(\s*"([\w-]{1,60})"/g)) envPrefix(sink, "config crate", m[1]);
  for (const m of text.matchAll(/\bEnv::prefixed\(\s*"([\w-]{1,60})"/g)) envPrefix(sink, "Figment", m[1]);
  for (const m of text.matchAll(/#\[(?:arg|clap)\(([^\]]{0,600})\]/g)) {
    const env = /\benv\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"/.exec(m[1]);
    if (!env) continue;
    const end = (m.index ?? 0) + m[0].length;
    // the field this attribute belongs to, past further attributes and doc comments
    const field = /^(?:\s*(?:#\[[^\]]{0,600}\]|\/\/[^\n]*))*\s*(?:pub(?:\([\w:]+\))?\s+)?\w+\s*:\s*(\w+)/.exec(text.slice(end, end + 1500));
    const optional = /\bdefault_value|\bdefault_missing_value/.test(m[1]) || /^(?:Option|bool|Vec)$/.test(field?.[1] ?? "");
    sink.add(env[1], sink.lineAt((m.index ?? 0) + m[0].indexOf(env[0])), { optional });
  }
  // a settings macro that reads each field by its uppercased name, `stringify!([<$name:upper>])`: `smtp_port: u16, true, def, 587;`
  if (/\bstringify!\(\s*\[<\s*\$\w+:upper\s*>\]/.test(text)) {
    for (const m of text.matchAll(/^[ \t]*([a-z][a-z0-9_]{0,100})[ \t]*:[ \t]*\w+[ \t]*,[ \t]*\S/gm)) sink.mark(`envkey:Rust config macro|${m[1].toUpperCase()}`);
  }
  if (!/\buse\s+std::env::(?:var\b|\{[^}]*\bvar\b)/.test(text)) return;
  for (const m of text.matchAll(/(?<![\w.:])var(?:_os)?\(\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*\)(\s*\.\s*(?:ok|is_ok|is_err|is_some|is_none|unwrap_or\w*|map_or\w*)\b)?/g)) {
    sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: Boolean(m[2]) });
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
  // [ \t]*, not \s*: with the m flag \s* would run over every following blank line, quadratic on a file of blank lines
  for (const m of text.matchAll(/^[ \t]*image:[ \t]*["']?([^\s"'#]+)/gm)) {
    const parts = m[1].split(/[:@]/)[0].toLowerCase().split("/");
    const name = parts.pop();
    if (!name) continue;
    sink.mark(`image:${name}`);
    // `mcr.microsoft.com/mssql/server`: the last segment alone is too generic to name the image
    if (parts.length) sink.mark(`image:${parts.pop()}/${name}`);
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
      if (entry) sink.provide(entry[1], file, true);
    }
  }
}

/** @type {Pattern[]} */
const RUBY_PATTERNS = [
  { re: re(String.raw`\bENV\[\s*${Q}${K}${QS}\s*\]`), member: true },
  { re: re(String.raw`\bENV\.fetch\(\s*${Q}${K}${QS}`), call: true },
];

/** @type {Language[]} */
export const LANGUAGES = [
  {
    name: "JavaScript / TypeScript",
    test: byExt(".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte", ".astro"),
    comments: COMMENT_STYLES.js,
    patterns: [
      { re: re(String.raw`\b${JS_ENV}\??\.${K}\b(?!\s*\()`), member: true },
      { re: re(String.raw`\b${JS_ENV}(?:\?\.)?\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bDeno\.env\.get\(\s*${Q}${K}${QS}`), call: true },
    ],
    extra: jsExtra,
    // `deps.env.LOGIN_MAX`, `const { env } = deps; env.LOGIN_MAX`: maybe not the environment, but enough not to call the key unused
    mentions: (text) => [...text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]*)\b/g)].map((m) => m[1]),
  },
  { name: "Vite index.html", test: byName(/^index\.html$/i), comments: COMMENT_STYLES.html, patterns: [{ re: /%(?<key>[A-Z][A-Z0-9_]*)%/g }] },
  {
    name: "Python",
    test: byExt(".py"),
    comments: COMMENT_STYLES.python,
    patterns: [
      { re: re(String.raw`\b(?:getenv|environ\.get|environ\.setdefault|environ\.pop)\(\s*${Q}${K}${QS}`), call: true },
      { re: re(String.raw`\benviron\[\s*${Q}${K}${QS}\s*\]`) },
    ],
    extra: pyExtra,
  },
  {
    name: "C# / .NET",
    test: byExt(".cs"),
    comments: COMMENT_STYLES.c,
    patterns: [{ re: re(String.raw`\bGetEnvironmentVariable\(\s*@?"${K}"`), call: true }],
    extra: csExtra,
  },
  {
    name: "PHP / Laravel",
    test: byExt(".php"),
    comments: COMMENT_STYLES.php,
    patterns: [
      { re: re(String.raw`(?<![\w$>:])(?:env|getenv)\(\s*${Q}${K}${QS}`), call: true },
      { re: re(String.raw`\$_ENV\[\s*${Q}${K}${QS}\s*\]`), member: true },
    ],
  },
  {
    name: "Go",
    test: byExt(".go"),
    comments: COMMENT_STYLES.c,
    patterns: [{ re: re(String.raw`\bos\.Getenv\(\s*"${K}"`) }, { re: re(String.raw`\bos\.LookupEnv\(\s*"${K}"`), optional: true }],
    extra: goExtra,
  },
  {
    name: "Ruby",
    test: byExt(".rb", ".rake"),
    comments: COMMENT_STYLES.ruby,
    patterns: RUBY_PATTERNS,
    // `%w[SMTP_HOST SMTP_PORT].each { |k| ENV[k] }`: names read through a word list
    mentions: (text) => [...text.matchAll(/%[wWiI][[({]([^[\](){}%]{0,2000})[\])}]/g)].flatMap((m) => m[1].match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) ?? []),
  },
  {
    // Rails reads config/database.yml, storage.yml, cable.yml through ERB: `<%= ENV.fetch("DB_HOST") { "localhost" } %>`
    name: "ERB templates and YAML",
    test: (file) => /\.(?:erb|ya?ml)$/i.test(file),
    comments: COMMENT_STYLES.yaml,
    patterns: RUBY_PATTERNS,
  },
  {
    // entrypoint and run scripts: `$SMTPD_PORT` counts as a use of a documented key, never as an undocumented one
    name: "Shell scripts",
    test: (file) => /\.(?:sh|bash)$/i.test(file) || /^(?:docker-)?entrypoint$/i.test(file),
    comments: COMMENT_STYLES.yaml,
    patterns: [],
    mentions: (text) => [...text.matchAll(/\$\{?([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]),
  },
  {
    name: "Rust",
    test: byExt(".rs"),
    comments: COMMENT_STYLES.rust,
    patterns: [
      // `env::var("X").ok()`, `.is_ok()`, `.unwrap_or(...)`: the code copes without it
      {
        re: re(String.raw`\b(?:env|dotenvy?)::var(?:_os)?\(\s*"${K}"\s*\)\s*\.\s*(?:ok|is_ok|is_err|is_some|is_none|unwrap_or\w*|map_or\w*)\b`),
        optional: true,
      },
      { re: re(String.raw`\b(?:env|dotenvy?)::var(?:_os)?\(\s*"${K}"`), call: true },
      { re: re(String.raw`\benv!\(\s*"${K}"`) },
      { re: re(String.raw`\boption_env!\(\s*"${K}"`), optional: true },
    ],
    extra: rustExtra,
  },
  {
    name: "Java / Kotlin / Scala",
    test: byExt(".java", ".kt", ".kts", ".groovy", ".scala"),
    comments: COMMENT_STYLES.rust,
    extra: jvmExtra,
    patterns: [
      { re: re(String.raw`\bSystem\.getenv\(\s*\)\s*\.\s*getOrDefault\(\s*"${K}"`), optional: true },
      // a fallback or null check wraps the read: requireNonNullElse(System.getenv("X"), "1"), Optional.ofNullable(...), getenv("X") != null
      {
        re: re(String.raw`\b(?:requireNonNullElse(?:Get)?|ofNullable|firstNonNull|defaultIfBlank|defaultIfEmpty|defaultString|toString)\(\s*System\.getenv\(\s*"${K}"`),
        optional: true,
      },
      { re: re(String.raw`\bSystem\.getenv\(\s*"${K}"\s*\)\s*(?:[!=]=\s*null\b|\?\.)`), optional: true },
      // Kotlin declares it nullable: `val port: String? = System.getenv("X")`
      { re: re(String.raw`:\s*String\?\s*=\s*System\.getenv\(\s*"${K}"`), optional: true },
      { re: re(String.raw`\bSystem\.getenv\(\s*(?:\)\s*\.\s*get\(\s*)?"${K}"`), call: true },
      // Spring `@Value("${JWT_SECRET}")`; `${JWT_SECRET:dev}` has a default. Lowercase `${app.name}` is a property, not a variable
      { re: re(String.raw`@Value\(\s*"\$\{${UPPER_K}:`), optional: true },
      { re: re(String.raw`@Value\(\s*"\$\{${UPPER_K}\}`) },
      // Scala: `sys.env("X")` throws without it; `.get` returns an Option, `.getOrElse` has a default
      { re: re(String.raw`\bsys\.env\.(?:get|getOrElse|contains)\(\s*"${K}"`), optional: true },
      { re: re(String.raw`\bsys\.env\(\s*"${K}"`) },
    ],
  },
  {
    // Typesafe Config (Akka, Play): `${?DB_URL}` overrides from the environment if set, `${DB_URL}` requires it
    name: "HOCON config",
    test: byName(/^(?:application|reference)(?:[.-][\w-]+)?\.conf$/i),
    comments: COMMENT_STYLES.php,
    patterns: [{ re: re(String.raw`\$\{\?${UPPER_K}\}`), optional: true }, { re: re(String.raw`\$\{${UPPER_K}\}`) }],
  },
  {
    name: "Swift",
    test: byExt(".swift"),
    comments: COMMENT_STYLES.rust,
    patterns: [
      { re: re(String.raw`\bProcessInfo\.processInfo\.environment\[\s*"${K}"\s*\]`), member: true },
      // Vapor's `Environment.get("X")`
      { re: re(String.raw`\bEnvironment\.get\(\s*"${K}"`), call: true },
      { re: re(String.raw`(?<![\w.])getenv\(\s*"${K}"`), call: true },
    ],
  },
  {
    name: "Dart / Flutter",
    test: byExt(".dart"),
    comments: COMMENT_STYLES.c,
    patterns: [
      { re: re(String.raw`\bPlatform\.environment\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bPlatform\.environment\.containsKey\(\s*${Q}${K}${QS}`), optional: true },
      // flutter_dotenv / dotenv: `dotenv.env['X']`, `dotenv.get('X', fallback: …)`, `dotenv.maybeGet('X')`
      { re: re(String.raw`\bdotenv\.env\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bdotenv\.maybeGet\(\s*${Q}${K}${QS}`), optional: true },
      { re: re(String.raw`\bdotenv\.get\(\s*${Q}${K}${QS}`), call: true },
      // `--dart-define` / `--dart-define-from-file=.env` values; a `defaultValue:` makes it optional
      { re: re(String.raw`\b(?:String|int|bool)\.fromEnvironment\(\s*${Q}${K}${QS}`), call: true },
    ],
  },
  {
    name: "Elixir",
    test: byExt(".ex", ".exs"),
    comments: COMMENT_STYLES.ruby,
    patterns: [
      // `System.fetch_env("X")` returns {:ok, v} | :error, so the code handles a missing key
      { re: re(String.raw`\bSystem\.fetch_env\(\s*"${K}"`), optional: true },
      { re: re(String.raw`\bSystem\.(?:get_env|fetch_env!)\(\s*"${K}"`), call: true },
      // the project's own helpers around it: `get_var_from_path_or_env(config_dir, "SECRET_KEY_BASE")`, `get_bool_env("X", true)`
      { re: re(String.raw`(?<![\w.:])(?=[a-z_]*env)[a-z_]+[?!]?\(\s*(?:[\w.@]{1,60},\s*)?"${UPPER_K}"`), call: true },
    ],
  },
  {
    // Spring Boot, Quarkus and Micronaut fill `${DB_URL}` / `${DB_URL:jdbc:...}` from the environment
    name: "Spring / Quarkus / Micronaut config",
    test: byName(/^(?:application|bootstrap)(?:-[\w-]+)?\.(?:properties|ya?ml)$/i),
    comments: COMMENT_STYLES.yaml,
    patterns: [{ re: re(String.raw`\$\{${UPPER_K}:`), optional: true }, { re: re(String.raw`\$\{${UPPER_K}\}`) }],
    // relaxed binding: SPRING_DATASOURCE_URL in the environment overrides spring.datasource.url
    mentions: springEnvNames,
  },
  {
    name: "C / C++",
    test: byExt(".c", ".h", ".cc", ".cpp", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".ino", ".m", ".mm"),
    comments: COMMENT_STYLES.cpp,
    patterns: [
      // a read the code tests before use is optional: `if (const char* v = getenv("X"))`, `getenv("X") ? ... : ...`
      { re: re(String.raw`\bif\s*\(\s*(?:const\s+)?(?:[\w:]{1,60}\s*\*?\s*\w{1,60}\s*=\s*)?${C_GETENV}\(\s*${C_STR}${K}"\s*\)\s*\)`), optional: true },
      { re: re(String.raw`${C_GETENV}\(\s*${C_STR}${K}"\s*\)\s*\?(?![?:.])`), optional: true },
      { re: re(String.raw`${C_GETENV}\(\s*${C_STR}${K}"`), call: true },
      // the name is the last argument: _dupenv_s(&buf, &len, "X"), getenv_s(&len, buf, size, "X")
      { re: re(String.raw`\b(?:_w?dupenv_s|getenv_s|_wgetenv_s)\([^;)"]{0,120},\s*${C_STR}${K}"`) },
      { re: re(String.raw`\bGetEnvironmentVariable[AW]?\(\s*(?:TEXT\(\s*|_T\(\s*)?${C_STR}${K}"`) },
    ],
  },
  {
    name: "Prisma",
    test: (file) => extname(file).toLowerCase() === ".prisma" || /^prisma\.config\.[cm]?[jt]s$/i.test(basename(file)),
    comments: COMMENT_STYLES.c,
    patterns: [{ re: re(String.raw`\benv\(\s*${Q}${K}${QS}\s*\)`) }],
  },
  {
    name: "Docker Compose",
    test: byName(/^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i),
    comments: COMMENT_STYLES.yaml,
    // `$${X}` and `$$X` are escapes: a literal `$` for the container's shell, not interpolation
    patterns: [{ re: /(?<!\$)\$\{(?<key>[A-Za-z_][A-Za-z0-9_]*)(?:(?<def>:?[-?+])|(?=}))/g }, { re: /(?<![$\w])\$(?<key>[A-Za-z_][A-Za-z0-9_]*)/g }],
    extra: composeExtra,
  },
];

export const DEFAULT_IGNORE_DIRS = [
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit",
  ".vercel", ".netlify", ".turbo", ".cache", "coverage", "vendor", "target", ".venv", "venv",
  "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".idea", ".vscode", ".worktrees",
  ".claude", ".pnpm-store", ".yarn", ".expo", ".angular", ".gradle", "Pods", "DerivedData",
];

/** Keys set by the OS, runtimes and CI — nobody documents them in .env.example. */
export const DEFAULT_IGNORE_KEYS = [
  "NODE_ENV", "CI", "HOME", "PATH", "PWD", "USER", "USERNAME", "SHELL", "TERM", "TZ", "LANG", "HOSTNAME",
  "TMPDIR", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "MODE", "DEV", "PROD", "SSR", "BASE_URL",
  "__*", "NEXT_RUNTIME", "NEXT_PHASE", "npm_*", "ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT", "LC_*",
  // the interpreter's own; your PYTHON_BIN or PYTHON_SANDBOX_URL are checked
  "PYTHONPATH", "PYTHONHOME", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "PYTHONIOENCODING", "PYTHONUTF8",
  "PYTHONHASHSEED", "PYTHONWARNINGS", "PYTHONSTARTUP", "PYTHONOPTIMIZE", "PYTHONBREAKPOINT", "PYTHONFAULTHANDLER",
  "PYTHONPYCACHEPREFIX", "PYTHONNOUSERSITE", "PYTHONUSERBASE", "PYTHONSAFEPATH", "PYTHONDEVMODE", "PYTHONTRACEMALLOC",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "CARGO_*", "VITEST", "VITEST_*", "JEST_WORKER_ID",
  // set by the JVM, the desktop session and the dynamic linker; C, C++ and Java programs read them
  "JAVA_HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_*", "LD_LIBRARY_PATH", "LD_PRELOAD", "DYLD_*",
  // telemetry opt-outs read by libraries (consoledonottrack.com, Scarf, Chroma)
  "DO_NOT_TRACK", "SCARF_NO_ANALYTICS", "ANONYMIZED_TELEMETRY",
  // set by GitHub Actions; GITHUB_CLIENT_ID or GITHUB_TOKEN of your app are not in this list
  "RUNNER_*", "GITHUB_ACTION", "GITHUB_ACTION_*", "GITHUB_ACTIONS", "GITHUB_ACTOR", "GITHUB_ACTOR_ID", "GITHUB_API_URL",
  "GITHUB_BASE_REF", "GITHUB_ENV", "GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "GITHUB_GRAPHQL_URL", "GITHUB_HEAD_REF",
  "GITHUB_JOB", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_REF", "GITHUB_REF_*", "GITHUB_REPOSITORY", "GITHUB_REPOSITORY_*",
  "GITHUB_RETENTION_DAYS", "GITHUB_RUN_*", "GITHUB_SERVER_URL", "GITHUB_SHA", "GITHUB_STEP_SUMMARY",
  "GITHUB_TRIGGERING_ACTOR", "GITHUB_WORKFLOW", "GITHUB_WORKFLOW_*", "GITHUB_WORKSPACE",
  // set by Vercel and Netlify on deploy; your own VERCEL_API_KEY is not
  "VERCEL", "VERCEL_ENV", "VERCEL_URL", "VERCEL_BRANCH_URL", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL_REGION",
  "VERCEL_DEPLOYMENT_ID", "VERCEL_GIT_*", "VERCEL_SKEW_PROTECTION_ENABLED", "VERCEL_AUTOMATION_BYPASS_SECRET", "VERCEL_OIDC_TOKEN",
  "NEXT_PUBLIC_VERCEL_ENV", "NEXT_PUBLIC_VERCEL_URL", "NEXT_PUBLIC_VERCEL_BRANCH_URL", "NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL",
  "NEXT_PUBLIC_VERCEL_GIT_*", "NETLIFY", "NETLIFY_DEV", "NETLIFY_LOCAL", "NETLIFY_IMAGES_CDN_DOMAIN",
];

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * A source file's text, or null when it's left out: over MAX_FILE_BYTES (generated or vendored) or unreadable.
 * Either is recorded in `skipped`. UTF-16 with a BOM (PowerShell's Out-File, some Windows editors) is decoded.
 *
 * @param {string} full
 * @param {string} rel
 * @param {SkippedFile[]} skipped
 * @returns {string | null}
 */
function readSource(full, rel, skipped) {
  let bytes;
  try {
    if (statSync(full).size > MAX_FILE_BYTES) {
      skipped.push({ file: rel, reason: "too big" });
      return null;
    }
    bytes = readFileSync(full);
  } catch {
    skipped.push({ file: rel, reason: "unreadable" });
    return null;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString("utf16le");
  return bytes.toString("utf8");
}

/** Test code sets and mocks variables; it isn't what the app needs at runtime. `--include-tests` scans it anyway. */
export const TEST_DIRS = ["test", "tests", "__tests__", "__mocks__", "spec", "specs", "e2e", "cypress", ".storybook"];
const TEST_PROJECT = /\.Tests?$/; // .NET test projects: Api.Tests
// test runner and synthetic-monitoring configs read E2E_BASE_URL, SLOWMO, CI…; next/drizzle/prisma configs are the app's own
const TEST_FILE =
  /(?:\.(?:test|spec)\.[^.]+$|_test\.(?:go|py)$|^test_.*\.py$|^conftest\.py$|Tests?\.cs$|^(?:playwright|vitest|jest|cypress|checkly)\.config\.[cm]?[jt]s$)/;
/** .NET build output; skipped only next to a project file, so a Node or Go `bin/` is still read */
const NET_OUTPUT = new Set(["bin", "obj"]);
const NET_PROJECT = /\.(?:cs|fs|vb)proj$/i;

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
 * @param {(index: number) => boolean} [skip] matches starting where this is true are ignored
 */
function applyPatterns(text, patterns, sink, skip) {
  for (const p of patterns) {
    for (const m of text.matchAll(p.re)) {
      const key = m.groups?.key;
      if (!key || skip?.(m.index ?? 0)) continue;
      const end = (m.index ?? 0) + m[0].length;
      const after = text.slice(end, end + 40);
      const def = m.groups?.def;
      if (ASSIGNMENT.test(after) || DELETION.test(text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0))) continue;
      const optional =
        Boolean(p.optional) || (def !== undefined && /^:?[-+]/.test(def)) || (p.call === true && CALL_DEFAULT.test(after)) || (p.member === true && MEMBER_DEFAULT.test(after));
      sink.add(key, sink.lineAt(m.index ?? 0), { optional });
    }
  }
}

const MENTION = /(['"`])([A-Z][A-Z0-9]*_[A-Z0-9_]+)\1/g;
const LARAVEL_CONFIG = /(?:^|\/)config\/(?:[\w-]+\/)*[\w-]+\.php$/i;
/** keys of Laravel's and PHP packages' own config files (framework, Scout, Cashier, Sentry…): drivers nobody uses read them with no default */
const LARAVEL_KEYS = keyMatcher(PROFILES.filter((p) => p.markers.some((m) => m.startsWith("composer:"))).flatMap((p) => p.keys));

const PY_CONDITIONAL = /\bif\b(.*?)\belse\b/g;
const PY_PRESENCE = /(?:\b(?:get|getenv)\(\s*(['"])([A-Za-z_]\w*)\1\s*\)|(['"])([A-Za-z_]\w*)\3\s+(?:not\s+)?in\b)/g;

/**
 * Python conditional expressions that test the key before reading it, one line each:
 * `env["EXPIRES"] if env.get("EXPIRES") else None`, `os.environ["X"] if "X" in os.environ else None`.
 * Without the key the code takes the `else` branch, so the key is optional.
 *
 * @param {string} code
 * @returns {string[]} `KEY:line`
 */
function pyGuarded(code) {
  /** @type {string[]} */
  const ids = [];
  code.split("\n").forEach((text, i) => {
    for (const cond of text.matchAll(PY_CONDITIONAL)) {
      for (const p of cond[1].matchAll(PY_PRESENCE)) ids.push(`${p[2] ?? p[4]}:${i + 1}`);
    }
  });
  return ids;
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
  /** @type {Provided[]} */
  const provided = [];
  /** @type {Binding[]} */
  const bindings = [];
  /** @type {Map<string, OptionClass>} */
  const optionClasses = new Map();
  /** @type {Set<string>} */
  const markers = new Set();
  /** @type {WrapperDef[]} */
  const wrapperDefs = [];
  /** @type {KeyCall[]} */
  const calls = [];
  /** @type {Set<string>} */
  const mentions = new Set();
  /** @type {Set<string>} `KEY:line` reads guarded by a presence check of the same key */
  const guarded = new Set();
  /** @type {string[]} */
  const envExports = [];
  /** @type {ImportDecl[]} */
  const imports = [];
  const langs = LANGUAGES.filter((l) => l.test(file));
  if (langs.length) {
    /** @type {Sink} */
    const sink = {
      add(key, line, flags = {}) {
        const id = `${key}:${line}`;
        if (found.has(id)) return;
        found.set(id, { key, line, ...(flags.optional ? { optional: true } : {}), ...(flags.ci ? { ci: true } : {}), ...(flags.schema ? { schema: true } : {}) });
      },
      section: (key, line) => sections.push({ key, line }),
      dynamic: (expr, line) => dynamic.push({ expr, line }),
      provide: (key, source, base = true) => provided.push({ key, source, base }),
      bind: (binding) => bindings.push(binding),
      optionClass: (name, cls) => optionClasses.set(name, cls),
      mark: (marker) => markers.add(marker),
      wrapper: (def) => wrapperDefs.push(def),
      call: (c) => calls.push(c),
      envExport: (name) => envExports.push(name),
      importDecl: (decl) => imports.push(decl),
      lineAt: lineIndex(text),
    };
    for (const lang of langs) {
      const code = lang.comments ? stripComments(text, lang.comments) : text;
      applyPatterns(code, lang.patterns, sink);
      lang.extra?.(code, sink, file);
      if (lang.name === "Python") for (const id of pyGuarded(code)) guarded.add(id);
      if (lang.name !== "Docker Compose") for (const m of code.matchAll(MENTION)) mentions.add(m[2]);
      if (lang.mentions) for (const key of lang.mentions(code)) mentions.add(key);
    }
  }
  // a key defined by an env schema (zod, envalid, t3-env) takes its optionality from the schema alone
  const fromSchema = new Set([...found.values()].filter((f) => f.schema).map((f) => f.key));
  // Stock config/*.php of Laravel and its packages reads every driver's keys with no default (`env('POSTMARK_TOKEN')`): optional.
  // Your own `env('STRIPE_SECRET_KEY')` there, without a default, stays required.
  const laravelConfig = LARAVEL_CONFIG.test(file.split(sep).join("/"));
  const result = [...found.values()]
    .filter((f) => f.schema || !fromSchema.has(f.key))
    .map(({ key, line, optional, ci }) => ({
      key,
      line,
      ...(optional || guarded.has(`${key}:${line}`) || (laravelConfig && LARAVEL_KEYS(key)) ? { optional: true } : {}),
      ...(ci ? { ci } : {}),
    }))
    .sort((a, b) => a.line - b.line);
  return { found: result, sections, dynamic, provided, markers, bindings, optionClasses, wrappers: wrapperDefs, calls, mentions, schemaKeys: [...fromSchema], envExports, imports };
}

/**
 * Reads in a file through names it imported from a module that exports the environment.
 *
 * @param {string} text
 * @param {string[]} aliases
 * @returns {Found[]}
 */
function aliasReads(text, aliases) {
  const code = stripComments(text, COMMENT_STYLES.c);
  /** @type {Map<string, Found>} */
  const found = new Map();
  const none = () => {};
  /** @type {Sink} */
  const sink = {
    add(key, line, flags = {}) {
      if (!found.has(`${key}:${line}`)) found.set(`${key}:${line}`, { key, line, ...(flags.optional ? { optional: true } : {}) });
    },
    section: none, dynamic: none, provide: none, bind: none, optionClass: none, mark: none, wrapper: none, call: none, envExport: none, importDecl: none,
    lineAt: lineIndex(code),
  };
  for (const alias of aliases) readsVia(code, alias, sink, "js");
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/**
 * The module an import points to, among the modules that export the environment.
 * `./env` is resolved from the importing file; `@server/utils/environment` or `~/lib/env` match by path suffix,
 * since tsconfig aliases aren't read.
 *
 * @param {string} from importing file, relative to the root
 * @param {string} spec
 * @param {Map<string, Set<string>>} envModules module path without extension → exported names
 * @returns {Set<string> | undefined}
 */
function envModuleOf(from, spec, envModules) {
  const target = spec.replace(/\.(?:[cm]?[jt]sx?)$/, "").replace(/\/index$/, "");
  if (target.startsWith(".")) {
    const dir = dirname(from.split(sep).join("/"));
    const parts = [];
    for (const p of `${dir}/${target}`.split("/")) {
      if (p === "..") parts.pop();
      else if (p !== "." && p !== "") parts.push(p);
    }
    return envModules.get(parts.join("/"));
  }
  if (!target.includes("/")) return undefined;
  const tail = target.replace(/^[@~#][\w-]*\//, "");
  for (const [path, names] of envModules) if (path === target || path.endsWith(`/${tail}`) || path === tail) return names;
  return undefined;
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
 * @param {{ ignoreDirs?: string[], ignoreKeys?: string[], includeTests?: boolean, workspaces?: boolean }} [options]
 *   workspaces — also read the workspace packages the app depends on (default true)
 * @returns {ScanResult}
 */
export function scanProject(root, options = {}) {
  const gitignore = gitignoreRules(root);
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...gitignore.names, ...(options.ignoreDirs ?? [])]);
  const skipDir = (/** @type {string} */ name, /** @type {string} */ rel, /** @type {boolean} */ netProject) =>
    ignoreDirs.has(name) || gitignore.paths.has(rel) || (netProject && NET_OUTPUT.has(name));
  const testDir = (/** @type {string} */ name) => !options.includeTests && (TEST_DIRS.includes(name) || TEST_PROJECT.test(name));
  const ignoreKeys = [...DEFAULT_IGNORE_KEYS, ...(options.ignoreKeys ?? [])];
  const ignored = keyMatcher(ignoreKeys);
  /** @type {ScanResult} */
  const result = {
    files: 0,
    usages: new Map(),
    sections: new Map(),
    dynamic: [],
    provided: new Map(),
    implicit: [],
    testKeys: new Set(),
    mentions: new Set(),
    ignoreKeys,
    workspaceKeys: new Set(),
    workspaces: [],
    skipped: [],
  };
  /** @type {Set<string>} */
  const markers = new Set();
  /** @type {(Binding & { file: string })[]} */
  const bindings = [];
  /** @type {Map<string, OptionClass & { file: string }>} */
  const optionClasses = new Map();
  /** @type {(WrapperDef & { file: string })[]} */
  const wrapperDefs = [];
  /** @type {(KeyCall & { file: string, test: boolean })[]} */
  const calls = [];
  /** @type {Map<string, string[]>} key → files of the env schemas (zod, envalid, env classes) that define it */
  const schemaFiles = new Map();
  /** @type {Map<string, Set<string>>} modules exporting the environment: path without extension → exported names */
  const envModules = new Map();
  /** @type {{ file: string, full: string, imports: ImportDecl[], test: boolean }[]} */
  const importers = [];

  /** @param {Map<string, Usage[]>} map @param {string} key @param {Usage} usage */
  const push = (map, key, usage) => {
    const list = map.get(key) ?? [];
    if (!list.some((u) => u.file === usage.file && u.line === usage.line)) list.push(usage);
    map.set(key, list);
  };

  /**
   * A separate checkout inside the tree is not this project: inside a repo, any child with `.git` (a worktree such as
   * `.codex-worktrees/x`, a submodule, a nested clone); in a plain folder holding several repos, only worktrees
   * (`.git` is a file), so the repos themselves are still read.
   *
   * @param {string} dir @param {boolean} inRepo
   */
  const otherCheckout = (dir, inRepo) => {
    const git = join(dir, ".git");
    if (!existsSync(git)) return false;
    return inRepo || Boolean(statSync(git, { throwIfNoEntry: false })?.isFile());
  };

  /**
   * @param {string} dir
   * @param {boolean} inTests test code: read only to learn which keys it uses
   * @param {boolean} inRepo `dir` is inside a git checkout
   */
  const walk = (dir, inTests, inRepo) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip it rather than fail the whole scan
    }
    const netProject = entries.some((e) => e.isFile() && NET_PROJECT.test(e.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) {
        if (skipDir(entry.name, rel, netProject) || existsSync(join(full, "pyvenv.cfg")) || otherCheckout(full, inRepo)) continue;
        walk(full, inTests || testDir(entry.name), inRepo || existsSync(join(full, ".git")));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!inTests) readManifest(entry.name, full, rel, markers, result.provided);
      if (entry.name.includes(".min.") || !LANGUAGES.some((l) => l.test(entry.name))) continue;
      const text = readSource(full, rel, result.skipped);
      if (text === null) continue;
      const r = extractFile(text, rel);
      for (const m of r.mentions) result.mentions.add(m);
      const test = inTests || (!options.includeTests && TEST_FILE.test(entry.name));
      if (r.envExports.length) {
        const path = rel.replace(/\.[^./]+$/, "").replace(/\/index$/, "");
        envModules.set(path, new Set([...(envModules.get(path) ?? []), ...r.envExports]));
      }
      if (r.imports.length) importers.push({ file: rel, full, imports: r.imports, test });
      if (test) {
        for (const { key } of r.found) result.testKeys.add(key);
        for (const c of r.calls) calls.push({ ...c, file: rel, test: true });
        for (const w of r.wrappers) wrapperDefs.push({ ...w, file: rel });
        continue;
      }
      result.files++;
      for (const { key, line, ...flags } of r.found) if (!ignored(key)) push(result.usages, key, { file: rel, line, ...flags });
      for (const key of r.schemaKeys) schemaFiles.set(key, [...(schemaFiles.get(key) ?? []), rel]);
      for (const { key, line } of r.sections) push(result.sections, key, { file: rel, line });
      for (const { expr, line } of r.dynamic) result.dynamic.push({ file: rel, line, expr });
      for (const p of r.provided) provide(result.provided, p);
      for (const m of r.markers) markers.add(m);
      for (const b of r.bindings) bindings.push({ ...b, file: rel });
      for (const [name, cls] of r.optionClasses) optionClasses.set(name, { ...cls, file: rel });
      for (const w of r.wrappers) wrapperDefs.push({ ...w, file: rel });
      for (const c of r.calls) calls.push({ ...c, file: rel, test: false });
    }
  };
  walk(root, false, insideRepo(root));

  // `import environment from "@server/utils/environment"` where that module exports process.env: environment.KEY is a read
  if (envModules.size) {
    for (const f of importers) {
      const aliases = f.imports.filter((i) => envModuleOf(f.file, i.spec, envModules)?.has(i.imported)).map((i) => i.local);
      if (!aliases.length) continue;
      const text = readSource(f.full, f.file, []);
      if (text === null) continue;
      for (const { key, line, ...flags } of aliasReads(text, aliases)) {
        if (f.test) result.testKeys.add(key);
        else if (!ignored(key)) push(result.usages, key, { file: f.file, line, ...flags });
      }
    }
  }

  // env helpers: a function reading the variable its first argument names, directly or through another helper
  const helpers = new Set(wrapperDefs.filter((w) => w.direct).map((w) => w.name));
  /** @type {Map<string, string[]>} helper name → functions that call it with their own first parameter */
  const callers = new Map();
  for (const w of wrapperDefs) for (const v of w.via) callers.set(v, [...(callers.get(v) ?? []), w.name]);
  for (const queue = [...helpers]; queue.length; ) {
    for (const name of callers.get(queue.pop() ?? "") ?? []) if (!helpers.has(name)) helpers.add(name), queue.push(name);
  }
  // a second argument is a fallback only for helpers that take one: getConfigValue(key, defaultValue), not requireEnv(key, error)
  const takesDefault = new Set(wrapperDefs.filter((w) => helpers.has(w.name) && w.defaultArg).map((w) => w.name));
  // `this.get("X")` with a common method name is some other class's method unless the helper is in the same file
  /** @type {Map<string, Set<string>>} */
  const definedIn = new Map();
  for (const w of wrapperDefs) definedIn.set(w.name, (definedIn.get(w.name) ?? new Set()).add(w.file));
  for (const c of calls) {
    if (!helpers.has(c.name) || ignored(c.key)) continue;
    if (c.member && GENERIC_METHOD.test(c.name) && !definedIn.get(c.name)?.has(c.file)) continue;
    if (c.test) {
      result.testKeys.add(c.key);
      continue;
    }
    const optional = c.fallback || (c.withArg && takesDefault.has(c.name));
    push(result.usages, c.key, { file: c.file, line: c.line, ...(optional ? { optional: true } : {}) });
  }
  // `process.env[key]` inside a helper is resolved through its callers, so it's not an unchecked dynamic read
  /** @type {Map<string, [number, number][]>} */
  const helperLines = new Map();
  for (const w of wrapperDefs) if (helpers.has(w.name)) helperLines.set(w.file, [...(helperLines.get(w.file) ?? []), [w.line, w.endLine]]);
  result.dynamic = result.dynamic.filter((d) => !helperLines.get(d.file)?.some(([a, b]) => a <= d.line && d.line <= b));

  // an env schema decides a key's optionality for the whole project: `configService.get("PORT")` elsewhere
  // reads a value the schema already defaulted
  for (const [key, files] of schemaFiles) {
    const uses = result.usages.get(key);
    if (uses) result.usages.set(key, uses.filter((u) => files.includes(u.file)));
  }

  // options classes bound to a section: every property is a key under it
  for (const b of bindings) {
    const cls = optionClasses.get(b.cls);
    const section = b.section ?? (b.sectionOf ? optionClasses.get(b.sectionOf)?.sectionName : undefined);
    if (!cls || !section) continue;
    push(result.sections, `${section}__`, { file: b.file, line: b.line });
    for (const prop of cls.props) {
      const key = `${section}__${prop.name}`;
      if (!ignored(key)) push(result.usages, key, { file: cls.file, line: prop.line, ci: true, ...(prop.optional ? { optional: true } : {}) });
    }
  }

  const all = [...markers];
  for (const profile of PROFILES) {
    const hit = keyMatcher(profile.markers);
    if (all.some(hit)) result.implicit.push({ source: profile.source, keys: profile.keys });
  }
  // config libraries reading a whole prefix (`envprefix:Viper|APP_`) or keys named in another form (`envkey:Viper|DB_HOST`)
  /** @type {Map<string, string[]>} */
  const bySource = new Map();
  for (const m of all) {
    const named = /^env(prefix|key):(.+)\|(.+)$/.exec(m);
    if (!named) continue;
    const source = named[2];
    const key = named[1] === "prefix" ? `${named[3]}*` : named[3];
    bySource.set(source, [...(bySource.get(source) ?? []), key]);
  }
  for (const [source, keys] of bySource) result.implicit.push({ source, keys });

  if (options.workspaces !== false) {
    for (const dir of workspaceDeps(root)) {
      const sub = scanProject(dir, { ...options, workspaces: false });
      for (const key of [...sub.usages.keys(), ...sub.testKeys, ...sub.mentions]) result.workspaceKeys.add(key);
      for (const i of sub.implicit) if (!result.implicit.some((x) => x.source === i.source)) result.implicit.push(i);
      result.workspaces.push(relative(root, dir).split(sep).join("/"));
    }
  }
  return result;
}

/**
 * In a monorepo (pnpm, npm, yarn or bun workspaces), the local packages `root` depends on, directly or through
 * each other: `apps/web` → `@dub/email` → `packages/email`. Empty outside a monorepo or at its root.
 *
 * @param {string} root
 * @returns {string[]} absolute directories
 */
export function workspaceDeps(root) {
  const app = resolve(root);
  /** @param {string} dir */
  const manifest = (dir) => {
    try {
      return parseJson(readFileSync(join(dir, "package.json"), "utf8"));
    } catch {
      return null;
    }
  };
  /** @param {any} json */
  const depsOf = (json) =>
    ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((f) => Object.keys(json?.[f] ?? {}));
  if (!manifest(app)) return [];

  /** @type {string[]} */
  let patterns = [];
  let top = "";
  for (let dir = dirname(app), i = 0; i < 6 && dir !== dirname(dir); dir = dirname(dir), i++) {
    const json = manifest(dir);
    const ws = Array.isArray(json?.workspaces) ? json.workspaces : json?.workspaces?.packages;
    if (Array.isArray(ws)) patterns = ws;
    else if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
      let yaml = "";
      try {
        yaml = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8").replace(/\r/g, "");
      } catch {
        // unreadable: treated as a workspace with no packages
      }
      const block = /^packages\s*:\s*\n((?:[ \t]+-.*\n?|[ \t]*#.*\n?|[ \t]*\n)*)/m.exec(yaml)?.[1] ?? "";
      patterns = [...block.matchAll(/^[ \t]+-\s*["']?([^"'#\s]+)/gm)].map((m) => m[1]);
    }
    if (patterns.length) {
      top = dir;
      break;
    }
  }
  if (!top) return [];

  /** @type {Map<string, string>} package name → directory */
  const byName = new Map();
  /** @param {string} dir */
  const add = (dir) => {
    const name = manifest(dir)?.name;
    if (typeof name === "string" && resolve(dir) !== app) byName.set(name, resolve(dir));
  };
  /** @param {string} dir */
  const subdirs = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== "node_modules").map((e) => join(dir, e.name));
    } catch {
      return [];
    }
  };
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    const parts = pattern.replace(/\/+$/, "").split("/");
    /** @type {string[]} */
    let dirs = [top];
    for (const part of parts) {
      if (part === "**") dirs = dirs.flatMap((d) => [d, ...subdirs(d), ...subdirs(d).flatMap(subdirs)]);
      else if (part.includes("*")) {
        const re = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
        dirs = dirs.flatMap((d) => subdirs(d).filter((s) => re.test(basename(s))));
      } else dirs = dirs.map((d) => join(d, part));
    }
    for (const d of dirs) add(d);
  }

  /** @type {Set<string>} */
  const seen = new Set();
  const queue = depsOf(manifest(app));
  while (queue.length && seen.size < 200) {
    const dir = byName.get(queue.pop() ?? "");
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    queue.push(...depsOf(manifest(dir)));
  }
  return [...seen];
}

/**
 * Dependency manifests tell which SDKs are in use; appsettings.json provides .NET config values.
 * A manifest that can't be parsed is skipped: it only refines the result.
 *
 * @param {string} name
 * @param {string} full
 * @param {string} rel
 * @param {Set<string>} markers
 * @param {Map<string, Provided>} provided
 */
function readManifest(name, full, rel, markers, provided) {
  const lower = name.toLowerCase();
  const isManifest =
    lower === "package.json" || lower === "composer.json" || lower === "pyproject.toml" || lower === "pipfile" || lower === "gemfile" ||
    lower === "pom.xml" || /^build\.gradle(?:\.kts)?$/.test(lower) || lower === "go.mod" || lower === "cargo.toml" ||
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
  } else if (lower === "pom.xml") {
    for (const m of text.matchAll(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/g)) markers.add(`maven:${m[1]}`);
  } else if (lower.startsWith("build.gradle")) {
    // "org.springframework.boot:spring-boot-starter-web:3.2.0", plugin id "org.springframework.boot"
    for (const m of text.matchAll(/["']([\w.-]+):([\w.-]+)(?::[^"'\s]*)?["']/g)) markers.add(`maven:${m[2]}`);
    if (/\bid\s*\(?\s*["']org\.springframework\.boot["']/.test(text)) markers.add("maven:spring-boot");
    if (/\bid\s*\(?\s*["']io\.quarkus["']/.test(text)) markers.add("maven:quarkus");
  } else if (lower === "go.mod") {
    for (const m of text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w]+\/[\w./-]+)\s+v\d/gm)) markers.add(`go:${m[1]}`);
  } else if (lower === "cargo.toml") {
    for (const m of text.matchAll(/^\s*([\w-]+)\s*=\s*(?:"|\{)/gm)) markers.add(`cargo:${m[1]}`);
  } else if (lower === "gemfile") {
    for (const m of text.matchAll(/^[ \t]*gem[ \t(]+['"]([\w.-]+)['"]/gm)) markers.add(`gem:${m[1]}`);
  } else if (/\.(?:cs|fs|vb)proj$/.test(lower)) {
    markers.add("dotnet");
    for (const m of text.matchAll(/<PackageReference\s+Include="([^"]+)"/g)) markers.add(`nuget:${m[1]}`);
  } else if (lower.startsWith("appsettings")) {
    /** @type {string[]} */
    const keys = [];
    flatten(parseJson(text.replace(/^\s*\/\/.*$/gm, "")), "", keys);
    // appsettings.Development.json / .Local.json don't exist in production: they don't excuse a missing .env.example entry
    const base = lower === "appsettings.json";
    for (const key of keys) provide(provided, { key, source: rel, base });
  } else {
    for (const dep of pythonDeps(text)) markers.add(`py:${dep}`);
  }
}

/**
 * A value that applies everywhere wins over one for a single environment.
 *
 * @param {Map<string, Provided>} map
 * @param {Provided} entry
 */
function provide(map, entry) {
  const lower = entry.key.toLowerCase();
  const prev = map.get(lower);
  if (!prev || (!prev.base && entry.base)) map.set(lower, entry);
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
  for (const m of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]\n]*\])?\s*(?:[<>=!~;@][^"'\n]*)?["']/g)) names.add(m[1]);
  return [...names].map((n) => n.toLowerCase().replace(/[._]/g, "-"));
}

/**
 * Is `dir` inside a git checkout: does it or a folder above it hold `.git`?
 *
 * @param {string} dir
 */
function insideRepo(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (d === dirname(d)) return false;
  }
}

/**
 * Plain directories listed in the root .gitignore; glob patterns are left alone.
 * `dist/` matches a directory of that name anywhere; `/storage` and `app/cache` only that path from the root, as git does.
 *
 * @param {string} root
 */
function gitignoreRules(root) {
  /** @type {{ names: string[], paths: Set<string> }} */
  const rules = { names: [], paths: new Set() };
  let text;
  try {
    text = readFileSync(join(root, ".gitignore"), "utf8");
  } catch {
    return rules; // no .gitignore
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("!") || line.startsWith(".env")) continue;
    const path = line.replace(/\/$/, "");
    if (!/^\/?[\w.-]+(?:\/[\w.-]+)*$/.test(path)) continue;
    if (path.includes("/")) rules.paths.add(path.replace(/^\//, ""));
    else rules.names.push(path);
  }
  return rules;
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
