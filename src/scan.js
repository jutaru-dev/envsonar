// @ts-check
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, sep } from "node:path";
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
 * }} ScanResult
 * @typedef {{
 *   add: (key: string, line: number, flags?: Flags) => void,
 *   section: (prefix: string, line: number) => void,
 *   dynamic: (expr: string, line: number) => void,
 *   provide: (key: string, source: string, base?: boolean) => void,
 *   bind: (binding: Binding) => void,
 *   optionClass: (name: string, cls: OptionClass) => void,
 *   mark: (marker: string) => void,
 *   lineAt: (offset: number) => number,
 * }} Sink
 * @typedef {{ re: RegExp, call?: boolean, member?: boolean, optional?: boolean }} Pattern
 * @typedef {{ line: string[], block: [string, string][], quotes: string, multiline?: string, triple?: boolean, lineAfterSpace?: boolean }} CommentStyle
 * @typedef {{ name: string, test: (file: string) => boolean, comments?: CommentStyle, patterns: Pattern[], extra?: (text: string, sink: Sink, file: string) => void }} Language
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
/** a write, not a read: `process.env.X = "1"`, `os.environ["X"] += ...`, `process.env.X ??= ...` */
const ASSIGNMENT = /^\s*(?:=(?![=>])|[-+*%&|^]=|\/=|\?\?=|\|\|=|&&=|\+\+|--)/;
/** `delete process.env.X`, `del os.environ["X"]` */
const DELETION = /\b(?:delete|del)\s+(?:os\.)?$/;

/** @type {Record<string, CommentStyle>} */
export const COMMENT_STYLES = {
  c: { line: ["//"], block: [["/*", "*/"]], quotes: "'\"`", multiline: "`" },
  rust: { line: ["//"], block: [["/*", "*/"]], quotes: '"' },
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
 * The expression that starts at `from` and runs to the next top-level `,` or the closing bracket:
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
    } else if (ch === "," && depth === 0) return text.slice(from, i);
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
  if (lang === "js") patterns.push({ re: re(String.raw`(?<![\w$.])${n}\.${K}\b(?!\s*\()`), member: true });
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
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*(?:str|num|bool|port|url|email|host|json)\s*\(/g)) {
      const expr = expressionAt(text, (m.index ?? 0) + m[0].length);
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: /\bdefault\s*:/.test(expr), schema: true });
    }
  }
  // zod schemas parsed from the environment, and @t3-oss/env: createEnv({ server: { DATABASE_URL: z.string() } })
  if (/\bcreateEnv\s*\(|\b(?:safeParse|parse)\(\s*(?:process\.env|import\.meta\.env)\b/.test(text)) {
    for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*:\s*z\s*\./g)) {
      const expr = expressionAt(text, (m.index ?? 0) + m[0].length);
      // the schema decides: t3-env's `runtimeEnv: { PORT: process.env.PORT }` only passes the value through
      sink.add(m[1], sink.lineAt(m.index ?? 0), { optional: /\.\s*(?:default|optional)\s*\(/.test(expr), schema: true });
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
      let value = f[3]?.trim();
      // Field( spread over several lines by a formatter: read on until the parentheses balance
      for (let k = j + 1; value !== undefined && k < lines.length && balance(value) > 0; k++) value = `${value} ${lines[k].trim()}`;
      const alias = /\b(?:validation_)?alias\s*=\s*['"]([^'"]+)['"]/.exec(value ?? "")?.[1];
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
  for (const m of text.matchAll(/(?<attrs>(?:\[[^\]]*\]\s*)*)\bpublic\s+(?<req>required\s+)?(?<type>[\w.?]+)\s+(?<name>[A-Z]\w*)\s*\{\s*get;\s*(?:set|init);\s*\}(?:\s*=\s*(?<init>[^;]+);)?/g)) {
    const g = m.groups ?? {};
    if (!SIMPLE_TYPE.test(g.type)) continue; // nested option classes and collections aren't followed
    const pos = (m.index ?? 0) + g.attrs.length;
    const cls = owner(pos);
    if (!cls) continue;
    const init = g.init?.trim();
    const required = Boolean(g.req) || /\bRequired\b/.test(g.attrs);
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
      if (entry) sink.provide(entry[1], file, true);
    }
  }
}

/** @type {Language[]} */
export const LANGUAGES = [
  {
    name: "JavaScript / TypeScript",
    test: byExt(".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte", ".astro"),
    comments: COMMENT_STYLES.c,
    patterns: [
      { re: re(String.raw`\b${JS_ENV}\.${K}\b(?!\s*\()`), member: true },
      { re: re(String.raw`\b${JS_ENV}\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bDeno\.env\.get\(\s*${Q}${K}${QS}`), call: true },
    ],
    extra: jsExtra,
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
    patterns: [
      { re: re(String.raw`\bENV\[\s*${Q}${K}${QS}\s*\]`), member: true },
      { re: re(String.raw`\bENV\.fetch\(\s*${Q}${K}${QS}`), call: true },
    ],
  },
  {
    name: "Rust",
    test: byExt(".rs"),
    comments: COMMENT_STYLES.rust,
    patterns: [
      { re: re(String.raw`\b(?:env|dotenvy?)::var(?:_os)?\(\s*"${K}"`), call: true },
      { re: re(String.raw`\benv!\(\s*"${K}"`) },
      { re: re(String.raw`\boption_env!\(\s*"${K}"`), optional: true },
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
    patterns: [{ re: /\$\{(?<key>[A-Za-z_][A-Za-z0-9_]*)(?:(?<def>:?[-?+])|(?=}))/g }, { re: /(?<![$\w])\$(?<key>[A-Za-z_][A-Za-z0-9_]*)/g }],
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
  "GITHUB_*", "RUNNER_*", "VERCEL_*", "NETLIFY_*", "npm_*", "ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT",
];

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** Test code sets and mocks variables; it isn't what the app needs at runtime. `--include-tests` scans it anyway. */
export const TEST_DIRS = ["test", "tests", "__tests__", "__mocks__", "spec", "specs", "e2e", "cypress"];
const TEST_PROJECT = /\.Tests?$/; // .NET test projects: Api.Tests
const TEST_FILE = /(?:\.(?:test|spec)\.[^.]+$|_test\.(?:go|py)$|^test_.*\.py$|^conftest\.py$|Tests?\.cs$)/;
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
      lineAt: lineIndex(text),
    };
    for (const lang of langs) {
      const code = lang.comments ? stripComments(text, lang.comments) : text;
      applyPatterns(code, lang.patterns, sink);
      lang.extra?.(code, sink, file);
    }
  }
  // a key defined by an env schema (zod, envalid, t3-env) takes its optionality from the schema alone
  const fromSchema = new Set([...found.values()].filter((f) => f.schema).map((f) => f.key));
  const result = [...found.values()]
    .filter((f) => f.schema || !fromSchema.has(f.key))
    .map(({ key, line, optional, ci }) => ({ key, line, ...(optional ? { optional } : {}), ...(ci ? { ci } : {}) }))
    .sort((a, b) => a.line - b.line);
  return { found: result, sections, dynamic, provided, markers, bindings, optionClasses };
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
 * @param {{ ignoreDirs?: string[], ignoreKeys?: string[], includeTests?: boolean }} [options]
 * @returns {ScanResult}
 */
export function scanProject(root, options = {}) {
  const gitignore = gitignoreRules(root);
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...gitignore.names, ...(options.ignoreDirs ?? []), ...(options.includeTests ? [] : TEST_DIRS)]);
  const skipDir = (/** @type {string} */ name, /** @type {string} */ rel, /** @type {boolean} */ netProject) =>
    ignoreDirs.has(name) || gitignore.paths.has(rel) || (netProject && NET_OUTPUT.has(name)) || (!options.includeTests && TEST_PROJECT.test(name));
  const ignored = keyMatcher([...DEFAULT_IGNORE_KEYS, ...(options.ignoreKeys ?? [])]);
  /** @type {ScanResult} */
  const result = { files: 0, usages: new Map(), sections: new Map(), dynamic: [], provided: new Map(), implicit: [] };
  /** @type {Set<string>} */
  const markers = new Set();
  /** @type {(Binding & { file: string })[]} */
  const bindings = [];
  /** @type {Map<string, OptionClass & { file: string }>} */
  const optionClasses = new Map();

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
    const netProject = entries.some((e) => e.isFile() && NET_PROJECT.test(e.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) {
        if (!skipDir(entry.name, rel, netProject) && !existsSync(join(full, "pyvenv.cfg"))) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      readManifest(entry.name, full, rel, markers, result.provided);
      if (entry.name.includes(".min.") || !LANGUAGES.some((l) => l.test(entry.name))) continue;
      if (!options.includeTests && TEST_FILE.test(entry.name)) continue;
      if (statSync(full).size > MAX_FILE_BYTES) continue;
      result.files++;
      const r = extractFile(readFileSync(full, "utf8"), rel);
      for (const { key, line, ...flags } of r.found) if (!ignored(key)) push(result.usages, key, { file: rel, line, ...flags });
      for (const { key, line } of r.sections) push(result.sections, key, { file: rel, line });
      for (const { expr, line } of r.dynamic) result.dynamic.push({ file: rel, line, expr });
      for (const p of r.provided) provide(result.provided, p);
      for (const m of r.markers) markers.add(m);
      for (const b of r.bindings) bindings.push({ ...b, file: rel });
      for (const [name, cls] of r.optionClasses) optionClasses.set(name, { ...cls, file: rel });
    }
  };
  walk(root);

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
 * @param {Map<string, Provided>} provided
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
  for (const m of text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~;@][^"']*)?["']/g)) names.add(m[1]);
  return [...names].map((n) => n.toLowerCase().replace(/[._]/g, "-"));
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
