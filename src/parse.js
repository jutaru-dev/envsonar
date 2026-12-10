// @ts-check

/**
 * @typedef {{ value: string, line: number, endLine: number }} Entry
 * @typedef {{ line: number, message: string }} ParseIssue
 * @typedef {{
 *   entries: Map<string, Entry>,
 *   duplicates: { key: string, lines: number[] }[],
 *   errors: ParseIssue[],
 *   commented?: Map<string, number>,
 * }} ParsedEnv
 *   commented — keys documented as a commented-out line, `# LOG_LEVEL=info`: optional settings shown but not set
 */

const COMMENTED = /^#\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/;
/** a .NET-style key commented out, `# Jwt__Key=` or `# AllowedHosts=*`: mixed case only with `__` or a camel hump, and `=` right after */
const COMMENTED_NET = /^#\s*([A-Z][A-Za-z0-9]*(?:__[A-Za-z0-9]+)+|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*)=/;

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/**
 * Parses dotenv text. Supports comments, `export KEY=...`, single/double/backtick quotes,
 * multi-line quoted values and inline `#` comments after unquoted values.
 * Never throws: malformed lines are reported in `errors`.
 *
 * @param {string} text
 * @returns {ParsedEnv}
 */
export function parseEnv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  /** @type {Map<string, number[]>} */
  const seen = new Map();
  /** @type {ParseIssue[]} */
  const errors = [];
  /** @type {Map<string, number>} */
  const commented = new Map();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i].trim();
    if (raw.startsWith("#")) {
      const key = (COMMENTED.exec(raw) ?? COMMENTED_NET.exec(raw))?.[1];
      if (key && !commented.has(key)) commented.set(key, lineNo);
      continue;
    }
    if (raw === "") continue;

    const body = raw.startsWith("export ") ? raw.slice(7).trimStart() : raw;
    const eq = body.indexOf("=");
    if (eq === -1) {
      errors.push({ line: lineNo, message: "expected KEY=VALUE" });
      continue;
    }
    const key = body.slice(0, eq).trim();
    if (!KEY.test(key)) {
      errors.push({ line: lineNo, message: "invalid key name" });
      continue;
    }

    let rest = body.slice(eq + 1).trimStart();
    let value;
    const quote = rest[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      // a quoted value may continue over the following lines until its closing quote
      let collected = rest.slice(1);
      let close = findClosing(collected, quote);
      let j = i;
      while (close === -1 && j + 1 < lines.length) {
        j++;
        collected += "\n" + lines[j];
        close = findClosing(collected, quote);
      }
      if (close === -1) {
        errors.push({ line: lineNo, message: "unterminated quoted value" });
        i = j;
        continue;
      }
      value = collected.slice(0, close);
      // one pass, so `\\n` stays a backslash followed by "n" instead of turning into a newline
      if (quote === '"') value = value.replace(/\\([nr"\\])/g, (_, c) => (c === "n" ? "\n" : c === "r" ? "\r" : c));
      i = j;
    } else {
      const hash = rest.startsWith("#") ? 0 : rest.search(/\s#/);
      value = (hash === -1 ? rest : rest.slice(0, hash)).trim();
    }

    const prev = seen.get(key);
    if (prev) prev.push(lineNo);
    else seen.set(key, [lineNo]);
    entries.set(key, { value, line: lineNo, endLine: i + 1 });
  }

  const duplicates = [...seen].filter(([, l]) => l.length > 1).map(([key, l]) => ({ key, lines: l }));
  return { entries, duplicates, errors, commented };
}

/**
 * @param {string} s
 * @param {string} quote
 */
function findClosing(s, quote) {
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\" && quote === '"') {
      k++;
      continue;
    }
    if (s[k] === quote) return k;
  }
  return -1;
}
