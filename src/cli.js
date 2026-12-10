// @ts-check
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { check, fixText } from "./check.js";
import { parseEnv } from "./parse.js";
import { scanProject } from "./scan.js";

/** read from package.json, which npm always ships, so a release bumps the version in one place */
export const VERSION = /** @type {{ version: string }} */ (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).version;

const HELP = `envsonar ${VERSION} — find env vars your code reads but .env.example forgot. Never prints a value.

Usage
  envsonar [dir] [options]

Checks
  ✗ undocumented   read in code, missing from .env.example
  ✗ missing        in .env.example, not set in .env          (only when .env exists)
  ! unused         in .env.example, read by nothing: not your code, not a framework, SDK or image
  ! defaulted      read with a fallback, missing from .env.example (shown with --optional)
  ! empty / extra / duplicate keys in .env

Reads JS/TS, Python, Java, Kotlin, Scala, C#, Go, PHP, Ruby, Rust, C/C++, Swift, Dart, Elixir.
Understands .NET IConfiguration and appsettings.json, pydantic-settings, Spring \${X} config,
Go env tags, envalid and zod env schemas, Prisma, SvelteKit $env, Docker Compose, and the
variables SDKs read on their own (AWS, OpenAI, Anthropic, Sentry, Auth.js, postgres image, …).

Options
  --fix                   add undocumented keys to .env.example (creates it if needed)
  --optional              also report (and --fix) keys that have a default in code
  --list                  print every env var the code reads, with where
  --example <path>        default: .env.example
  --env <path>            default: .env — checked only if it exists, unless set explicitly
  --no-code               skip scanning source files, only compare the env files
  --ignore <dir>          skip a directory (repeatable)
  --ignore-key <KEY>      skip a key; PREFIX_* works too (repeatable)
  --include-tests         also scan test files and dirs (test/, *.test.ts, test_*.py, …)
  --strict                warnings fail too
  --json                  machine-readable report
  --format <pretty|github>  github prints workflow annotations (auto on GitHub Actions)
  --no-color, -h/--help, -v/--version

Config: an "envsonar" object in package.json or .envsonarrc.json with the same names
(example, env, ignore, ignoreKeys, includeTests, strict, optional).

Exit codes: 0 clean · 1 problems found · 2 bad usage or unreadable file`;

/**
 * @typedef {{ out: (s: string) => void, err: (s: string) => void, cwd: string, color: boolean, githubActions?: boolean, githubOutput?: (s: string) => void }} Io
 *   githubOutput — appends step outputs (`errors=…`) on GitHub Actions
 * @typedef {{ example?: string, env?: string, ignore?: string[], ignoreKeys?: string[], includeTests?: boolean, strict?: boolean, optional?: boolean }} Config
 */

/**
 * Runs the CLI and returns the exit code; all output goes through `io`, so tests can capture it.
 *
 * @param {string[]} argv
 * @param {Io} io
 * @returns {number}
 */
export function run(argv, io) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        example: { type: "string" },
        env: { type: "string" },
        ignore: { type: "string", multiple: true },
        "ignore-key": { type: "string", multiple: true },
        "no-code": { type: "boolean", default: false },
        "include-tests": { type: "boolean" },
        fix: { type: "boolean", default: false },
        optional: { type: "boolean" },
        list: { type: "boolean", default: false },
        strict: { type: "boolean" },
        json: { type: "boolean", default: false },
        format: { type: "string" },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (e) {
    return usage(io, e instanceof Error ? e.message : String(e));
  }
  const { values: opt, positionals } = parsed;
  if (opt.help) return io.out(HELP), 0;
  if (opt.version) return io.out(VERSION), 0;
  if (positionals.length > 1) return usage(io, `expected one directory, got "${positionals.join(" ")}"`);
  if (opt.format && !["pretty", "github"].includes(opt.format)) return usage(io, `unknown --format "${opt.format}"`);

  const root = resolve(io.cwd, positionals[0] ?? ".");
  if (!existsSync(root)) return fail(io, `directory not found: ${positionals[0]}`);
  const config = loadConfig(root, io);
  if (config === null) return 2;

  const exampleName = opt.example ?? config.example ?? ".env.example";
  const envName = opt.env ?? config.env ?? ".env";
  const envRequired = Boolean(opt.env);
  const strict = opt.strict ?? config.strict ?? false;
  const showDefaulted = opt.optional ?? config.optional ?? false;
  const paint = painter(io.color && !opt["no-color"] && !opt.json);
  // relative to where envsonar runs, so annotations land; a file outside that dir gets its absolute path instead of ../../..
  const display = (/** @type {string} */ p) => {
    const full = resolve(root, p);
    const rel = relative(io.cwd, full);
    const shown = rel === ".." || rel.startsWith(`..${sep}`) ? full : rel;
    return visible(shown.split(sep).join("/") || p);
  };

  const scan = opt["no-code"]
    ? null
    : scanProject(root, {
        ignoreDirs: [...(config.ignore ?? []), ...(opt.ignore ?? [])],
        ignoreKeys: [...(config.ignoreKeys ?? []), ...(opt["ignore-key"] ?? [])],
        includeTests: opt["include-tests"] ?? config.includeTests ?? false,
      });

  if (opt.list) {
    if (!scan) return usage(io, "--list needs the code scan, drop --no-code");
    return list(scan, opt.json, paint, io, display);
  }

  const examplePath = resolve(root, exampleName);
  let exampleText = readOptional(examplePath, io);
  if (exampleText === undefined) return 2;
  if (exampleText === null && !opt.fix) {
    return fail(io, `${display(exampleName)} not found — run "envsonar --fix" to create it from your code`);
  }
  const example = parseEnv(exampleText ?? "");

  const envText = readOptional(resolve(root, envName), io);
  if (envText === undefined) return 2;
  if (envText === null && envRequired) return fail(io, `${display(envName)} not found`);
  const env = envText === null ? null : parseEnv(envText);

  // scan paths are relative to the scanned dir; reports use paths relative to where envsonar runs, like the env files
  const runCheck = (/** @type {import("./parse.js").ParsedEnv} */ ex) =>
    [
      ...check({ example: ex, exampleFile: display(exampleName), env, envFile: display(envName), scan, strict }).map((f) =>
        f.usages ? { ...f, file: display(f.file), usages: f.usages.map((u) => ({ ...u, file: display(u.file) })) } : f,
      ),
      // a file that wasn't read may hold keys: a warning, so --strict fails on it
      ...(scan?.skipped ?? []).map((s) => /** @type {import("./check.js").Finding} */ ({
        severity: strict ? "error" : "warning",
        code: "skipped",
        file: display(s.file),
        message: s.reason === "too big" ? "not scanned: over 2 MB" : "not scanned: unreadable",
      })),
    ];
  let all = runCheck(example);
  const shown = (/** @type {import("./check.js").Finding[]} */ list) => (showDefaulted ? list : list.filter((f) => f.code !== "defaulted"));
  let findings = shown(all);

  if (opt.fix) {
    const added = findings.filter((f) => f.code === "undocumented" || f.code === "defaulted");
    if (added.length) {
      try {
        appendFileSync(examplePath, fixText(added, !exampleText?.trim()));
        exampleText = readFileSync(examplePath, "utf8");
      } catch (e) {
        return fail(io, `cannot write ${display(exampleName)} (${/** @type {NodeJS.ErrnoException} */ (e).code ?? "unknown error"})`);
      }
      io.out(`${paint.green("✓")} added ${plural(added.length, "key")} to ${display(exampleName)}: ${added.map((f) => f.key).join(", ")}`);
      all = runCheck(parseEnv(exampleText));
      findings = shown(all);
    } else {
      io.out(`${paint.green("✓")} ${display(exampleName)} already documents every key the code reads`);
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.length - errors;
  const files = scan ? scan.files : 0;
  const hiddenDefaulted = all.length - findings.length;
  const frameworks = scan ? scan.implicit.map((i) => i.source) : [];
  const workspaces = scan?.workspaces ?? [];
  io.githubOutput?.(`errors=${errors}\nwarnings=${warnings}`);

  if (opt.json) {
    const dynamic = (scan?.dynamic ?? []).map((d) => ({ ...d, file: display(d.file) }));
    const skipped = (scan?.skipped ?? []).map((s) => ({ ...s, file: display(s.file) }));
    const report = { ok: errors === 0, errors, warnings, scannedFiles: files, frameworks, workspaces, hiddenDefaulted, findings, dynamic, skipped };
    io.out(JSON.stringify(report, null, 2));
    return errors ? 1 : 0;
  }

  const format = opt.format ?? (io.githubActions ? "github" : "pretty");
  if (format === "github") {
    for (const f of findings) {
      const level = f.severity === "error" ? "error" : "warning";
      const where = `file=${escapeProperty(f.file)}${f.line ? `,line=${f.line}` : ""}`;
      io.out(`::${level} ${where},title=${escapeProperty(`envsonar ${f.code}`)}::${escapeData(`${f.key ? `${f.key} ` : ""}${f.message}`)}`);
    }
  }

  const header = scan
    ? paint.dim(`envsonar · ${files} files scanned · ${scan.usages.size} keys in code · ${example.entries.size} in ${display(exampleName)}${env ? ` · ${display(envName)} checked` : ""}`)
    : paint.dim(`envsonar · ${display(exampleName)}${env ? ` vs ${display(envName)}` : ""}`);
  io.out(header);
  if (frameworks.length) io.out(paint.dim(`also read by: ${frameworks.join(", ")}`));
  if (workspaces.length) io.out(paint.dim(`workspace packages: ${workspaces.join(", ")}`));
  const notes = () => {
    if (hiddenDefaulted) io.out(paint.dim(`${plural(hiddenDefaulted, "key")} with a default in code not in ${display(exampleName)} — show with --optional`));
    if (scan?.dynamic.length) {
      const where = scan.dynamic.slice(0, 3).map((d) => `${display(d.file)}:${d.line}`).join(", ");
      io.out(paint.dim(`${plural(scan.dynamic.length, "dynamic read")} can't be checked: ${where}${scan.dynamic.length > 3 ? ", …" : ""}`));
    }
  };

  if (findings.length === 0) {
    io.out(`${paint.green("✓")} all in sync`);
    notes();
    return 0;
  }

  io.out("");
  const width = Math.max(...findings.map((f) => (f.key ?? "").length), 3);
  const msgWidth = Math.max(...findings.map((f) => f.message.length));
  for (const f of findings) {
    const mark = f.severity === "error" ? paint.red("✗") : paint.yellow("!");
    const more = f.usages && f.usages.length > 1 ? paint.dim(` (+${f.usages.length - 1})`) : "";
    const where = paint.dim(`${f.file}${f.line ? `:${f.line}` : ""}`) + more;
    io.out(`  ${mark} ${paint.bold((f.key ?? "").padEnd(width))}  ${f.message.padEnd(msgWidth)}  ${where}`);
  }
  const summary = [errors && paint.red(plural(errors, "error")), warnings && paint.yellow(plural(warnings, "warning"))].filter(Boolean).join(", ");
  const undocumented = findings.filter((f) => f.code === "undocumented").length;
  const hint = undocumented ? paint.dim(` · run envsonar --fix to add ${plural(undocumented, "key")} to ${display(exampleName)}`) : "";
  io.out(`\n${summary}${hint}`);
  notes();
  return errors ? 1 : 0;
}

/**
 * @param {import("./scan.js").ScanResult} scan
 * @param {boolean} json
 * @param {ReturnType<typeof painter>} paint
 * @param {Io} io
 * @param {(p: string) => string} display
 */
function list(scan, json, paint, io, display) {
  const keys = [...scan.usages].sort(([a], [b]) => a.localeCompare(b));
  const frameworks = scan.implicit.map((i) => i.source);
  if (json) {
    const report = { keys: Object.fromEntries(keys), sections: Object.fromEntries(scan.sections), dynamic: scan.dynamic, frameworks };
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  io.out(paint.dim(`envsonar · ${scan.files} files scanned · ${keys.length} keys`));
  if (frameworks.length) io.out(paint.dim(`also read by: ${frameworks.join(", ")}`));
  const width = Math.max(...keys.map(([k]) => k.length), 3);
  for (const [key, uses] of keys) {
    const more = uses.length > 1 ? paint.dim(` (+${uses.length - 1})`) : "";
    const tag = uses.every((u) => u.optional) ? paint.dim("  default") : "";
    io.out(`  ${paint.bold(key.padEnd(width))}  ${paint.dim(`${display(uses[0].file)}:${uses[0].line}`)}${more}${tag}`);
  }
  for (const [prefix, uses] of scan.sections) io.out(`  ${paint.bold(`${prefix}*`.padEnd(width))}  ${paint.dim(`${display(uses[0].file)}:${uses[0].line}  section`)}`);
  for (const d of scan.dynamic) io.out(`  ${paint.yellow("?")} ${paint.dim(`${d.expr}  ${display(d.file)}:${d.line}  dynamic, not checked`)}`);
  if (scan.skipped.length) io.out(paint.yellow(skippedNote(scan.skipped, display)));
  return 0;
}

// a string where an array is expected would be read char by char ("ABC" → A, B, C), "no" would be truthy
const CONFIG_TYPES = { example: "string", env: "string", ignore: "string[]", ignoreKeys: "string[]", includeTests: "boolean", strict: "boolean", optional: "boolean" };

/**
 * @param {string} root
 * @param {Io} io
 * @returns {Config | null}
 */
function loadConfig(root, io) {
  for (const [file, pick] of /** @type {const} */ ([
    [".envsonarrc.json", (/** @type {any} */ j) => j],
    ["package.json", (/** @type {any} */ j) => j.envsonar],
  ])) {
    const text = readOptional(resolve(root, file), io);
    if (text === undefined) return null;
    if (text === null) continue;
    try {
      const config = pick(JSON.parse(text));
      if (config === undefined) continue;
      if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error("expected an object");
      for (const [key, type] of Object.entries(CONFIG_TYPES)) {
        const value = config[key];
        if (value === undefined) continue;
        const ok = type === "string[]" ? Array.isArray(value) && value.every((v) => typeof v === "string") : typeof value === type;
        if (!ok) throw new Error(`"${key}" must be ${type === "string[]" ? "an array of strings" : `a ${type}`}, got ${JSON.stringify(value)}`);
      }
      return /** @type {Config} */ (config);
    } catch (e) {
      io.err(`envsonar: invalid config in ${file}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }
  return {};
}

/**
 * @param {string} path
 * @param {Io} io
 * @returns {string | null | undefined} null when the file doesn't exist, undefined when it can't be read
 */
function readOptional(path, io) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    const code = /** @type {NodeJS.ErrnoException} */ (e).code;
    if (code === "ENOENT") return null;
    io.err(`envsonar: cannot read ${path} (${code ?? "unknown error"})`);
    return undefined;
  }
}

/** @param {Io} io @param {string} message */
function usage(io, message) {
  io.err(`envsonar: ${message}\nRun "envsonar --help" for usage.`);
  return 2;
}

/** @param {Io} io @param {string} message */
function fail(io, message) {
  io.err(`envsonar: ${message}`);
  return 2;
}

/**
 * File names are written by whoever opens the PR. A control character in one would start a new output line,
 * and a line starting with `::` is a workflow command on GitHub Actions: show them as `\x0a` instead.
 *
 * @param {string} s
 */
export const visible = (s) => s.replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

/** Workflow command message text, escaped as @actions/toolkit does. @param {string} s */
export const escapeData = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
/** A workflow command property (`file=`, `title=`): `,` and `:` would end or split it. @param {string} s */
export const escapeProperty = (s) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/**
 * "not scanned: 2 files — dist/bundle.js (over 2 MB), secret.py (unreadable)", so a clean run can't hide them
 *
 * @param {import("./scan.js").SkippedFile[]} skipped
 * @param {(p: string) => string} display
 */
function skippedNote(skipped, display) {
  const what = skipped.slice(0, 3).map((s) => `${display(s.file)} (${s.reason === "too big" ? "over 2 MB" : "unreadable"})`);
  return `not scanned: ${plural(skipped.length, "file")} — ${what.join(", ")}${skipped.length > 3 ? ", …" : ""}`;
}

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** @param {boolean} on */
function painter(on) {
  /** @param {number} a @param {number} b */
  const wrap = (a, b) => (/** @type {string} */ s) => (on ? `\x1b[${a}m${s}\x1b[${b}m` : s);
  return { red: wrap(31, 39), green: wrap(32, 39), yellow: wrap(33, 39), dim: wrap(2, 22), bold: wrap(1, 22) };
}
