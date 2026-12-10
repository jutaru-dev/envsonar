// @ts-check
// Runs envsonar on the open-source corpus in corpus.json, each repository at its pinned commit.
//
//   node scripts/corpus.js <dir>            clone what's missing into <dir>, then scan every repository
//   node scripts/corpus.js <dir> --json     one JSON object per repository, for diffing two versions
//
// The clones are shallow, but together they take a few GB. Not part of the npm package.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [dir, flag] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node scripts/corpus.js <dir> [--json]");
  process.exit(2);
}
const bin = new URL("../bin/envsonar.js", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
/** @type {{ repo: string, commit: string }[]} */
const corpus = JSON.parse(readFileSync(new URL("corpus.json", import.meta.url), "utf8"));

for (const { repo, commit } of corpus) {
  const target = join(dir, repo.replace("/", "__"));
  if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
    const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-C", target, ...args], { stdio: "ignore" });
    git("init", "-q");
    git("fetch", "-q", "--depth", "1", `https://github.com/${repo}`, commit);
    git("checkout", "-q", "FETCH_HEAD");
  }
  let out;
  try {
    out = execFileSync(process.execPath, [bin, target, "--json"], { maxBuffer: 1 << 28 }).toString();
  } catch (e) {
    // exit code 1 means findings, not a failure
    out = /** @type {{ stdout: Buffer }} */ (e).stdout.toString();
  }
  /** @type {{ findings: { code: string, key: string }[] }} */
  const report = JSON.parse(out);
  /** @type {Record<string, number>} */
  const counts = {};
  for (const f of report.findings) counts[f.code] = (counts[f.code] ?? 0) + 1;
  if (flag === "--json") console.log(JSON.stringify({ repo, commit, findings: report.findings.map((f) => `${f.code} ${f.key}`) }));
  else console.log(`${repo.padEnd(42)} ${Object.entries(counts).map(([c, n]) => `${c} ${n}`).join(", ") || "clean"}`);
}
