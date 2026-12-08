import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { extractKeys, keyMatcher, scanProject } from "../src/scan.js";

const keys = (text, file) => extractKeys(text, file).map((k) => k.key);

test("JavaScript / TypeScript: dot, brackets, import.meta, Bun, Deno, destructuring", () => {
  const src = [
    "const a = process.env.DATABASE_URL;",
    "const b = process.env['REDIS_URL'];",
    'const c = import.meta.env.VITE_API_URL;',
    "const d = Bun.env.BUN_KEY;",
    'const e = Deno.env.get("DENO_KEY");',
    "const { STRIPE_KEY, SMTP_HOST: host, PORT = '3000' } = process.env;",
  ].join("\n");
  assert.deepEqual(keys(src, "app.ts").sort(), ["BUN_KEY", "DATABASE_URL", "DENO_KEY", "PORT", "REDIS_URL", "SMTP_HOST", "STRIPE_KEY", "VITE_API_URL"]);
});

test("dynamic access is not guessed", () => {
  assert.deepEqual(keys("const v = process.env[name]; const w = process.env[`X_${id}`];", "a.js"), []);
});

test("line numbers point at the usage", () => {
  assert.deepEqual(extractKeys("\n\nprocess.env.A\n", "a.js"), [{ key: "A", line: 3 }]);
});

test("Python", () => {
  const src = 'os.getenv("A")\nos.environ.get(\'B\', "x")\nos.environ["C"]\nos.environ.setdefault("D", "1")';
  assert.deepEqual(keys(src, "settings.py"), ["A", "B", "C", "D"]);
});

test("C#", () => {
  assert.deepEqual(keys('Environment.GetEnvironmentVariable("JWT_SECRET");', "Program.cs"), ["JWT_SECRET"]);
});

test("PHP / Laravel, without catching methods named env", () => {
  const src = "env('APP_KEY');\ngetenv(\"MAIL_HOST\");\n$_ENV['DB_HOST'];\n$this->env('NOPE');\nApp::env('NOPE2');";
  assert.deepEqual(keys(src, "config/app.php"), ["APP_KEY", "MAIL_HOST", "DB_HOST"]);
});

test("Go, Ruby, Rust", () => {
  assert.deepEqual(keys('os.Getenv("A")\nv, ok := os.LookupEnv("B")', "main.go"), ["A", "B"]);
  assert.deepEqual(keys("ENV['A']\nENV.fetch(\"B\")", "config.rb"), ["A", "B"]);
  assert.deepEqual(keys('env::var("A")\nenv!("B")\noption_env!("C")', "main.rs"), ["A", "B", "C"]);
});

test("Docker Compose interpolation, with defaults", () => {
  assert.deepEqual(extractKeys("p: ${PORT:-8081}", "compose.yaml"), [{ key: "PORT", line: 1, optional: true }]);
  const src = "image: app\nenvironment:\n  - DB=${DATABASE_URL}\n  - PORT=${PORT:-3000}\n  - KEY=${API_KEY:?required}";
  assert.deepEqual(keys(src, "docker-compose.yml"), ["DATABASE_URL", "PORT", "API_KEY"]);
  assert.deepEqual(keys(src, "compose.prod.yaml"), ["DATABASE_URL", "PORT", "API_KEY"]);
  assert.deepEqual(keys(src, "values.yml"), []);
});

test("unknown file types are skipped", () => {
  assert.deepEqual(keys("process.env.A", "notes.md"), []);
});

test("keyMatcher handles exact keys and prefixes", () => {
  const m = keyMatcher(["CI", "GITHUB_*"]);
  assert.ok(m("CI") && m("GITHUB_TOKEN"));
  assert.ok(!m("CIRCLE") && !m("GIT"));
});

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "envsonar-scan-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

test("scanProject walks the tree and skips noise", () => {
  const dir = tree({
    "src/db.ts": "process.env.DATABASE_URL\nprocess.env.NODE_ENV\nprocess.env.GITHUB_SHA",
    "src/mail.py": 'os.getenv("SMTP_HOST")',
    "node_modules/lib/index.js": "process.env.FROM_DEPENDENCY",
    "dist/bundle.js": "process.env.FROM_BUILD",
    "generated/out.js": "process.env.FROM_GITIGNORE",
    "public/app.min.js": "process.env.FROM_MINIFIED",
    "legacy/old.js": "process.env.LEGACY",
    ".gitignore": "/generated/\n*.log\n",
  });
  const { usages, files } = scanProject(dir, { ignoreDirs: ["legacy"] });
  assert.deepEqual([...usages.keys()].sort(), ["DATABASE_URL", "SMTP_HOST"]);
  assert.deepEqual(usages.get("DATABASE_URL"), [{ file: "src/db.ts", line: 1 }]);
  assert.equal(files, 2);
});

test("scanProject collects every usage and honours ignoreKeys", () => {
  const dir = tree({ "a.js": "process.env.A\nprocess.env.INTERNAL_X", "b/c.js": "\nprocess.env.A" });
  const { usages } = scanProject(dir, { ignoreKeys: ["INTERNAL_*"] });
  assert.deepEqual(usages.get("A"), [{ file: "a.js", line: 1 }, { file: "b/c.js", line: 2 }]);
  assert.ok(!usages.has("INTERNAL_X"));
});

test("a module exporting process.env is followed into the files that import it", () => {
  const dir = tree({
    "server/utils/environment.ts": "export default withFileSecrets(process.env);",
    "server/env.ts": 'import environment from "./utils/environment";\nexport const URL = environment.URL;\nconst x = environment["PORT"];',
    "plugins/oidc/env.ts": 'import environment from "@server/utils/environment";\n\nconst issuer = environment.OIDC_ISSUER_URL;',
    "lib/vars.js": "module.exports = process.env;",
    "app.js": 'const vars = require("./lib/vars.js");\nvars.REDIS_URL;',
    "named.ts": 'export const env = process.env;\nexport const OTHER = process.env.OTHER_KEY;',
    "use-named.ts": 'import { env as e, OTHER } from "./named";\ne.NAMED_KEY;\nOTHER.toString();',
    "unrelated.ts": 'import environment from "./somewhere-else";\nenvironment.NOT_ENV;',
    "spec/env.test.ts": 'import environment from "../server/utils/environment";\nenvironment.TEST_ONLY;',
  });
  const { usages, testKeys } = scanProject(dir);
  assert.deepEqual(usages.get("URL"), [{ file: "server/env.ts", line: 2 }]);
  assert.deepEqual(usages.get("PORT"), [{ file: "server/env.ts", line: 3 }]);
  assert.deepEqual(usages.get("OIDC_ISSUER_URL"), [{ file: "plugins/oidc/env.ts", line: 3 }]);
  assert.deepEqual(usages.get("REDIS_URL"), [{ file: "app.js", line: 2 }]);
  assert.deepEqual(usages.get("NAMED_KEY"), [{ file: "use-named.ts", line: 2 }]);
  assert.ok(usages.has("OTHER_KEY"));
  assert.ok(!usages.has("NOT_ENV"), "an import of a module that doesn't export the environment");
  assert.ok(!usages.has("toString"));
  assert.ok(testKeys.has("TEST_ONLY") && !usages.has("TEST_ONLY"));
});
