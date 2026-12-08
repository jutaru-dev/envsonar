// @ts-check
import { keyMatcher } from "./scan.js";

/**
 * @typedef {import("./parse.js").ParsedEnv} ParsedEnv
 * @typedef {import("./scan.js").Usage} Usage
 * @typedef {import("./scan.js").ScanResult} ScanResult
 * @typedef {"error" | "warning"} Severity
 * @typedef {"undocumented" | "defaulted" | "unused" | "missing" | "empty" | "extra" | "duplicate" | "syntax" | "skipped"} Code
 * @typedef {{
 *   severity: Severity,
 *   code: Code,
 *   key?: string,
 *   file: string,
 *   line?: number,
 *   message: string,
 *   usages?: Usage[],
 * }} Finding
 * @typedef {{
 *   example: ParsedEnv,
 *   exampleFile: string,
 *   env?: ParsedEnv | null,
 *   envFile?: string,
 *   scan?: ScanResult | null,
 *   strict?: boolean,
 * }} CheckInput
 */

/**
 * Cross-checks three sources of truth: the code, .env.example and (when present) .env.
 * Findings carry key names, files and line numbers only — values are never copied,
 * so a report can't leak a secret.
 *
 * Reads with a fallback in code come back as `defaulted` (a warning) instead of `undocumented`;
 * callers decide whether to show them.
 *
 * @param {CheckInput} input
 * @returns {Finding[]}
 */
export function check({ example, exampleFile, env = null, envFile = ".env", scan = null, strict = false }) {
  /** @type {Severity} */
  const warn = strict ? "error" : "warning";
  /** @type {Finding[]} */
  const findings = [];

  /** @type {[ParsedEnv, string][]} */
  const files = [[example, exampleFile]];
  if (env) files.push([env, envFile]);
  for (const [parsed, file] of files) {
    for (const e of parsed.errors) findings.push({ severity: "error", code: "syntax", file, line: e.line, message: e.message });
    for (const d of parsed.duplicates) {
      findings.push({
        severity: warn,
        code: "duplicate",
        key: d.key,
        file,
        line: d.lines[d.lines.length - 1],
        message: `defined ${d.lines.length} times (lines ${d.lines.join(", ")})`,
      });
    }
  }

  if (scan) {
    // commented-out `# JWT__KEY=dev` documents `Jwt__Key` too: .NET and pydantic match names case-insensitively
    const exampleLower = new Set([...example.entries.keys(), ...(example.commented?.keys() ?? [])].map((k) => k.toLowerCase()));
    for (const [key, uses] of [...scan.usages].sort(([a], [b]) => a.localeCompare(b))) {
      const ci = uses.every((u) => u.ci);
      if (example.entries.has(key) || (ci && exampleLower.has(key.toLowerCase())) || example.commented?.has(key)) continue;
      const provided = scan.provided.get(key.toLowerCase());
      if (provided?.base && (ci || provided.key === key)) continue;
      const defaulted = uses.every((u) => u.optional);
      findings.push({
        severity: defaulted ? warn : "error",
        code: defaulted ? "defaulted" : "undocumented",
        key,
        file: uses[0].file,
        line: uses[0].line,
        message: defaulted ? `has a default in code, missing from ${exampleFile}` : `used in code, missing from ${exampleFile}`,
        usages: uses,
      });
    }

    const consumed = consumedBy(scan);
    // `S3_URL=${HOST_NAME}:4566`: compose and dotenv-expand fill one value from another, so HOST_NAME is read
    const interpolated = new Set();
    for (const [key, entry] of example.entries) {
      for (const m of entry.value.matchAll(/\$\{([A-Za-z_]\w*)|\$([A-Za-z_]\w*)/g)) {
        const ref = m[1] ?? m[2];
        if (ref !== key) interpolated.add(ref);
      }
    }
    for (const [key, entry] of example.entries) {
      if (!consumed(key) && !interpolated.has(key)) {
        findings.push({ severity: warn, code: "unused", key, file: exampleFile, line: entry.line, message: "documented but never read in code" });
      }
    }
  }

  if (env) {
    // .NET config and pydantic match names case-insensitively, so `Jwt__Key` in code is `JWT__KEY` in the env files
    /** @type {Map<string, Usage[]>} */
    const ciUsages = new Map();
    for (const [key, uses] of scan?.usages ?? []) {
      if (uses.some((u) => u.ci)) ciUsages.set(key.toLowerCase(), [...(ciUsages.get(key.toLowerCase()) ?? []), ...uses]);
    }
    const usesOf = (/** @type {string} */ key) => scan?.usages.get(key) ?? ciUsages.get(key.toLowerCase());
    const envLower = new Map([...env.entries].map(([k, e]) => [k.toLowerCase(), e]));
    const lookup = (/** @type {string} */ key) => env.entries.get(key) ?? (ciUsages.has(key.toLowerCase()) ? envLower.get(key.toLowerCase()) : undefined);
    // a key the code reads with a fallback (or not at all) can be left out of .env: that's a warning, not an error
    const needed = (/** @type {string} */ key) => !scan || Boolean(usesOf(key)?.some((u) => !u.optional));
    for (const [key, entry] of example.entries) {
      const actual = lookup(key);
      if (!actual) {
        const severity = needed(key) ? "error" : warn;
        findings.push({ severity, code: "missing", key, file: exampleFile, line: entry.line, message: `not set in ${envFile}` });
      } else if (actual.value === "") {
        findings.push({ severity: warn, code: "empty", key, file: envFile, line: actual.line, message: "is empty" });
      }
    }
    // a commented-out `# DB_HOST=127.0.0.1` documents DB_HOST too (Laravel's stock .env.example), so setting it isn't extra
    const documented = (/** @type {string} */ key) => example.entries.has(key) || Boolean(example.commented?.has(key));
    const exampleKeysLower = new Set([...example.entries.keys(), ...(example.commented?.keys() ?? [])].map((k) => k.toLowerCase()));
    for (const [key, entry] of env.entries) {
      const lower = key.toLowerCase();
      if (!documented(key) && !(ciUsages.has(lower) && exampleKeysLower.has(lower))) {
        findings.push({ severity: warn, code: "extra", key, file: envFile, line: entry.line, message: `not documented in ${exampleFile}` });
      }
    }
  }

  // errors first; sort is stable, so the order inside each group is kept
  return findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
}

/**
 * Does anything read this key: the code, its tests, a string naming it, a workspace package the app depends on,
 * a bound .NET config section, appsettings.json,
 * or an SDK / framework / image? Ignored keys (CI, platform, OS) count as read.
 *
 * @param {ScanResult} scan
 * @returns {(key: string) => boolean}
 */
function consumedBy(scan) {
  const ciKeys = new Set([...scan.usages].filter(([, uses]) => uses.some((u) => u.ci)).map(([k]) => k.toLowerCase()));
  const sections = [...scan.sections.keys()].map((p) => p.toLowerCase());
  const implicit = keyMatcher([...scan.implicit.flatMap((i) => i.keys), ...(scan.ignoreKeys ?? [])]);
  return (key) => {
    const lower = key.toLowerCase();
    if (scan.usages.has(key) || ciKeys.has(lower) || implicit(key) || scan.testKeys?.has(key) || scan.mentions?.has(key) || scan.workspaceKeys?.has(key)) return true;
    if (sections.some((p) => lower.startsWith(p))) return true;
    return /(^|\/)appsettings[^/]*\.json$/i.test(scan.provided.get(lower)?.source ?? "");
  };
}

/**
 * Text to append to .env.example so every given key gets an empty entry,
 * each with a comment pointing at where the code reads it. A key with a default in code is written commented out,
 * `# PORT=`: copied to .env as `PORT=`, the empty string would override `?? 3000` or `os.getenv("PORT", "3000")`.
 *
 * @param {Finding[]} findings `undocumented` (and, if wanted, `defaulted`) findings
 * @param {boolean} fileIsEmpty
 */
export function fixText(findings, fileIsEmpty) {
  const add = findings.filter((f) => (f.code === "undocumented" || f.code === "defaulted") && f.key);
  if (add.length === 0) return "";
  const lines = fileIsEmpty ? [] : [""];
  lines.push("# added by envsonar");
  // the hint goes on its own line: Docker's env_file and some loaders treat inline `#` as part of the value
  for (const f of add) {
    const defaulted = f.code === "defaulted";
    lines.push(`# read in ${f.file}:${f.line}${defaulted ? " (has a default)" : ""}`, `${defaulted ? "# " : ""}${f.key}=`);
  }
  return lines.join("\n") + "\n";
}
