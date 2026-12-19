import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { check } from "../src/check.js";
import { parseEnv } from "../src/parse.js";
import { extractFile, extractKeys, scanProject } from "../src/scan.js";

const keys = (text, file) => extractKeys(text, file).map((k) => k.key);

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "envsonar-fw-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** findings for a project, as "code KEY" strings */
function findings(files, example) {
  const scan = scanProject(tree(files));
  return check({ example: parseEnv(example), exampleFile: ".env.example", scan }).map((f) => `${f.code} ${f.key}`);
}

test(".NET IConfiguration maps : to __ and spots defaults", () => {
  const src = [
    'var db = builder.Configuration.GetConnectionString("Db");',
    'var demo = config.GetValue<bool>("Shop:Demo");',
    'var key = _configuration["Jwt:Key"];',
    'var port = config.GetValue<int>("Smtp:Port", 25);',
    'var url = Configuration["PublicUrl"] ?? "http://localhost";',
    'services.Configure<MailOptions>(config.GetSection("Mail"));',
  ].join("\n");
  const r = extractFile(src, "Program.cs");
  assert.deepEqual(
    r.found.map((f) => [f.key, Boolean(f.optional)]),
    [["ConnectionStrings__Db", false], ["Shop__Demo", false], ["Jwt__Key", false], ["Smtp__Port", true], ["PublicUrl", true]],
  );
  assert.ok(r.found.every((f) => f.ci));
  assert.deepEqual(r.sections.map((s) => s.key), ["Mail__"]);
});

test(".NET: appsettings.json values and bound sections are not false positives", () => {
  const files = {
    "api/Api.csproj": "<Project />",
    "api/appsettings.json": JSON.stringify({ Jwt: { Issuer: "shop-api", Key: "" }, Logging: { LogLevel: { Default: "Information" } } }),
    "api/Program.cs": 'var a = config["Jwt:Issuer"]; var b = config["Jwt:Key"]; config.GetSection("Mail");',
  };
  // Jwt:Issuer has a value in appsettings.json → fine; Jwt:Key is empty there → must be documented (any casing)
  assert.deepEqual(findings(files, "Mail__Host=\nLogging__LogLevel__Default=\nASPNETCORE_URLS=\n"), ["undocumented Jwt__Key"]);
  assert.deepEqual(findings(files, "JWT__KEY=\n"), []);
});

test("pydantic-settings fields, env_prefix, aliases and defaults", () => {
  const src = [
    "from pydantic import Field",
    "from pydantic_settings import BaseSettings, SettingsConfigDict",
    "",
    "class Settings(BaseSettings):",
    '    model_config = SettingsConfigDict(env_prefix="APP_")',
    "    database_url: str",
    "    debug: bool = False",
    '    api_key: str = Field(alias="OPENAI_API_KEY")',
    "    workers: int = Field(default=4)",
    "",
    "    def helper(self) -> str:",
    "        local: int = 1",
    "",
    "class Other:",
    "    not_a_setting: str",
  ].join("\n");
  assert.deepEqual(
    extractKeys(src, "settings.py").map((f) => [f.key, Boolean(f.optional)]),
    [["APP_DATABASE_URL", false], ["APP_DEBUG", true], ["OPENAI_API_KEY", false], ["APP_WORKERS", true]],
  );
});

test("pydantic-settings env_prefix in every form: SettingsConfigDict, dict(), a dict literal, class Config", () => {
  const settings = (config) => `class Settings(BaseSettings):\n    ${config}\n    redis_url: str\n`;
  for (const config of [
    'model_config = SettingsConfigDict(env_prefix="APP_")',
    'model_config = dict(env_prefix="APP_")',
    'model_config = {"env_prefix": "APP_"}',
    "model_config = {'env_prefix': 'APP_'}",
    'class Config:\n        env_prefix = "APP_"',
  ]) {
    assert.deepEqual(keys(settings(config), "settings.py"), ["APP_REDIS_URL"], config);
  }
});

test("Python reads through an alias of os.environ", () => {
  const src = 'env = dict(os.environ)\nport = int(env.get("WEB_PORT", 8080))\ntoken = env["BOT_TOKEN"]\nos.getenv(name)';
  const r = extractFile(src, "config.py");
  assert.deepEqual(r.found.map((f) => [f.key, Boolean(f.optional)]), [["WEB_PORT", true], ["BOT_TOKEN", false]]);
  assert.deepEqual(r.dynamic.map((d) => d.expr), ["getenv(name)"]);
});

test("Python: a read guarded by a presence check of the same key in `x if cond else y` is optional", () => {
  const src = [
    "env = os.environ",
    'expires = date.fromisoformat(env["EXPIRES"]) if env.get("EXPIRES") else None',
    'b = os.environ["B"] if "B" in os.environ else None',
    'c = None if "C" not in os.environ else os.environ["C"]',
    'd = os.environ["D"] if os.getenv("OTHER") else None',
    'e = os.environ["E"]',
  ].join("\n");
  assert.deepEqual(
    extractKeys(src, "config.py").map((f) => `${f.key}${f.optional ? "?" : ""}`),
    // OTHER is only tested for presence, so it's optional too; the check doesn't guard D
    ["EXPIRES?", "B?", "C?", "OTHER?", "D", "E"],
  );
});

test("JS: aliases, envalid, zod and t3-env schemas, SvelteKit $env", () => {
  assert.deepEqual(keys("const env = process.env;\nenv.API_URL; env['TOKEN']; env.hasOwnProperty('x')", "a.ts").sort(), ["API_URL", "TOKEN"]);
  assert.deepEqual(keys("cleanEnv(process.env, {\n  PORT: port({ default: 3000 }),\n  DB_URL: url(),\n})", "env.ts"), ["PORT", "DB_URL"]);
  const zod = "const schema = z.object({\n  DATABASE_URL: z.string().url(),\n  LOG_LEVEL: z.string().default('info'),\n});\nexport const env = schema.parse(process.env);";
  assert.deepEqual(extractKeys(zod, "env.ts").map((f) => [f.key, Boolean(f.optional)]), [["DATABASE_URL", false], ["LOG_LEVEL", true]]);
  // a helper around the schema, and a schema named above (Infisical)
  const wrapped = "const flag = z.enum(['true', 'false']);\nconst s = z.object({\n  A: zpStr(z.string().optional()),\n  B: zpStr(z.string()),\n  C: flag.default('false'),\n  D: other.thing(),\n});\ns.safeParse(process.env);";
  assert.deepEqual(extractKeys(wrapped, "env.ts").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["A?", "B", "C?"]);
  const own = "const flag = z.string().optional();\nconst url = zpStr(\n  z.string().refine((v) => { const u = new URL(v); return u.ok; }).optional()\n);\nconst id = z.string();\nconst alias = url;\nconst s = z.object({ A: flag, B: url, C: id, D: alias });\nconst env = s.parse(process.env);\nexport const cfg = { E: env.A };";
  assert.deepEqual(extractKeys(own, "env.ts").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["A?", "B?", "C", "D?"], "a named schema brings its own .optional()");
  assert.deepEqual(keys("const s = z.object({ NOT_ENV: z.string() })", "schema.ts"), [], "zod alone is not an env schema");
  assert.deepEqual(keys("import { PUBLIC_API } from '$env/static/public';\nimport { env } from '$env/dynamic/private';\nenv.SECRET", "+page.server.ts"), ["PUBLIC_API", "SECRET"]);
});

test("JS: optional chaining, `?? {}` and the environment as a parameter", () => {
  assert.deepEqual(keys("import.meta.env?.VITE_NAME; process?.env?.A; process.env?.['B']", "a.ts").sort(), ["A", "B", "VITE_NAME"]);
  assert.deepEqual(keys("const { PORT, HOST } = process.env ?? {};\nconst env = process.env || {};\nenv.TOKEN", "a.js").sort(), ["HOST", "PORT", "TOKEN"]);
  assert.deepEqual(keys("export function options(\n  env: NodeJS.ProcessEnv = process.env,\n  uri = env.MONGO_URI,\n) { return env.POOL_SIZE; }", "db.ts").sort(), ["MONGO_URI", "POOL_SIZE"]);
  assert.deepEqual(keys("const load = (vars = process.env) => vars.API_URL + vars.length;", "a.js"), ["API_URL"]);
  assert.deepEqual(extractKeys("export const onCloudRun = (env: NodeJS.ProcessEnv) => Boolean(env.K_SERVICE);", "a.ts").map((f) => f.optional), [true], "probing a parameter doesn't require the key");
  assert.deepEqual(keys("function f(env: Settings) { return env.API_URL; }", "a.ts"), [], "a parameter of another type isn't a read");
});

test("JS: env.KEY from an unknown object only keeps a documented key from being called unused", () => {
  assert.deepEqual(findings({ "limits.ts": "const { env } = deps;\nexport const max = env.LOGIN_MAX ?? 7; env.OTHER_LIMIT;" }, "LOGIN_MAX=\nSTALE=\n"), ["unused STALE"]);
});

test("defaults: ??, ||, Python and PHP second argument, compose :-", () => {
  const opt = (text, file) => extractKeys(text, file).map((f) => `${f.key}${f.optional ? "?" : ""}`);
  assert.deepEqual(opt("process.env.A ?? 1; process.env.B || 2; f(process.env.C, process.env.D)", "a.js"), ["A?", "B?", "C", "D"]);
  assert.deepEqual(opt('os.getenv("A", "x")\nos.getenv("B")\nos.getenv("C") or "y"', "a.py"), ["A?", "B", "C?"]);
  assert.deepEqual(opt("env('A', 'x'); env('B');", "app/helpers.php"), ["A?", "B"]);
  // PHP's `?:` falls back on an unset and an empty value alike
  assert.deepEqual(opt("env('A') ?: env('B'); $_ENV['C'] ?: 'x'; $_ENV['D'];", "app/helpers.php"), ["A?", "B", "C?", "D"]);  // Laravel's stock config reads every driver's keys with no default: those are optional; the app's own keys are not
  assert.deepEqual(
    opt("env('A', 'x'); env('POSTMARK_TOKEN'); env('REVERB_APP_ID'); env('STRIPE_SECRET_KEY');", "config/services.php"),
    ["A?", "POSTMARK_TOKEN?", "REVERB_APP_ID?", "STRIPE_SECRET_KEY"],
  );
  assert.deepEqual(opt("x: ${A:-1}\ny: ${B}\nz: ${C:?err}\nw: $D", "compose.yaml"), ["A?", "B", "C", "D"]);
});

test("Go struct tags, Prisma schema, Vite index.html", () => {
  assert.deepEqual(keys('type C struct {\n  Port int `env:"PORT" envDefault:"8080"`\n  DB string `envconfig:"DB_URL"`\n}', "config.go"), ["PORT", "DB_URL"]);
  assert.deepEqual(keys('datasource db {\n  url = env("DATABASE_URL")\n  directUrl = env("DIRECT_URL")\n}', "prisma/schema.prisma"), ["DATABASE_URL", "DIRECT_URL"]);
  assert.deepEqual(keys('export default defineConfig({ datasource: { url: env("DATABASE_URL") } })', "prisma.config.ts"), ["DATABASE_URL"]);
  assert.deepEqual(keys("<title>%VITE_APP_TITLE%</title><div style='width:100%'>", "index.html"), ["VITE_APP_TITLE"]);
});

test("compose: environment entries satisfy the app, images and SDKs consume their own keys", () => {
  const files = {
    "compose.yaml": [
      "services:",
      "  db:",
      "    image: postgres:16-alpine",
      "  api:",
      "    environment:",
      "      Shop__Demo: ${SHOP_DEMO:-false}",
      "      - LEGACY=1",
      "    env_file: .env",
    ].join("\n"),
    "backend/Api.csproj": "<Project />",
    "backend/Program.cs": 'config.GetValue<bool>("Shop:Demo");',
    "web/package.json": JSON.stringify({ dependencies: { openai: "^5", "@aws-sdk/client-s3": "^3" } }),
  };
  const example = "SHOP_DEMO=\nPOSTGRES_PASSWORD=\nOPENAI_API_KEY=\nAWS_REGION=\nCOMPOSE_PROJECT_NAME=\nLEFTOVER=\n";
  assert.deepEqual(findings(files, example), ["unused LEFTOVER"]);
  const scan = scanProject(tree(files));
  assert.deepEqual(scan.implicit.map((i) => i.source), ["OpenAI SDK", "AWS SDK", "ASP.NET Core", "Docker Compose", "postgres image"]);
});

test("Clerk: keys its SDK reads on its own are not unused; other keys still are", () => {
  const files = {
    "package.json": JSON.stringify({ dependencies: { "@clerk/nextjs": "^7", next: "16" } }),
    "src/app/layout.tsx": "import { ClerkProvider } from '@clerk/nextjs';",
  };
  const example = "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=\nCLERK_SECRET_KEY=\nNEXT_PUBLIC_CLERK_SIGN_IN_URL=\nLEFTOVER=\n";
  assert.deepEqual(findings(files, example), ["unused LEFTOVER"]);
  assert.deepEqual(findings({ "package.json": JSON.stringify({ dependencies: { next: "16" } }) }, "CLERK_SECRET_KEY=\n"), ["unused CLERK_SECRET_KEY"]);
});

test("Laravel: framework config keys are not reported as unused", () => {
  const files = { "composer.json": JSON.stringify({ require: { "laravel/framework": "^11.0" } }), "config/app.php": "'name' => env('APP_NAME', 'Laravel'),", "artisan": "" };
  assert.deepEqual(findings(files, "APP_NAME=\nAPP_KEY=\nDB_PASSWORD=\nMAIL_MAILER=\nSTRIPE_SECRET=\n"), ["unused STRIPE_SECRET"]);
  assert.deepEqual(findings(files, "APP_NAME=\nMAILERSEND_API_KEY=\n"), ["unused MAILERSEND_API_KEY"]);
  const withDriver = { ...files, "composer.json": JSON.stringify({ require: { "laravel/framework": "^11.0", "mailersend/laravel-driver": "^3.0" } }) };
  assert.deepEqual(findings(withDriver, "APP_NAME=\nMAILERSEND_API_KEY=\n"), []);
});

test("nested compose interpolation finds both keys", () => {
  const found = extractKeys("url: '${PUBLIC_URL:-https://${DOMAIN:?Set the domain}}'", "compose.ops.yaml");
  assert.deepEqual(found.map((f) => `${f.key}${f.optional ? "?" : ""}`), ["PUBLIC_URL?", "DOMAIN"]);
});

test("a key missing from .env is an error only when code needs it", () => {
  const scan = scanProject(tree({ "a.py": 'os.getenv("REQUIRED")\nos.getenv("TUNING", "60")' }));
  const r = check({ example: parseEnv("REQUIRED=\nTUNING=\nCOMPOSE_ONLY=\n"), exampleFile: ".env.example", env: parseEnv(""), scan });
  const missing = r.filter((f) => f.code === "missing").map((f) => `${f.severity} ${f.key}`);
  assert.deepEqual(missing, ["error REQUIRED", "warning TUNING", "warning COMPOSE_ONLY"]);
});

test("other checkouts inside a repo are skipped: worktrees, submodules, nested clones", () => {
  const dir = tree({
    ".git/HEAD": "ref: refs/heads/main\n",
    "a.js": "process.env.A",
    ".codex-worktrees/x/.git": "gitdir: /repo/.git/worktrees/x\n",
    ".codex-worktrees/x/a.js": "process.env.WORKTREE",
    "vendor-lib/.git": "gitdir: ../.git/modules/vendor-lib\n",
    "vendor-lib/a.js": "process.env.SUBMODULE",
    "clone/.git/HEAD": "ref: refs/heads/main\n",
    "clone/a.js": "process.env.CLONE",
  });
  assert.deepEqual([...scanProject(dir).usages.keys()], ["A"]);
  // run from inside a worktree, its own files are read
  assert.deepEqual([...scanProject(join(dir, ".codex-worktrees/x")).usages.keys()], ["WORKTREE"]);
});

test("a plain folder of several repos: the repos are read, their worktrees are not", () => {
  const dir = tree({
    "infra/compose.yaml": "services:\n  api:\n    environment:\n      DB: ${DB_URL}\n",
    "api/.git/HEAD": "ref: refs/heads/main\n",
    "api/a.js": "process.env.API_KEY",
    "api/.codex-worktrees/x/.git": "gitdir: /api/.git/worktrees/x\n",
    "api/.codex-worktrees/x/a.js": "process.env.API_COPY",
    "web-wt/.git": "gitdir: /web/.git/worktrees/web-wt\n",
    "web-wt/a.js": "process.env.WEB_COPY",
  });
  assert.deepEqual([...scanProject(dir).usages.keys()].sort(), ["API_KEY", "DB_URL"]);
});

test("test runner and monitoring configs count as test code; app configs don't", () => {
  const files = {
    "playwright.config.ts": "process.env.E2E_BASE_URL",
    "vitest.config.mts": "process.env.VITEST_POOL",
    "checkly.config.ts": "process.env.CHECKLY_EMAIL",
    ".storybook/main.ts": "process.env.STORYBOOK_API",
    "next.config.ts": "process.env.FILES_ORIGIN",
    "drizzle.config.ts": "process.env.DATABASE_URL",
  };
  const scan = scanProject(tree(files));
  assert.deepEqual([...scan.usages.keys()].sort(), ["DATABASE_URL", "FILES_ORIGIN"]);
  assert.deepEqual([...scan.testKeys].sort(), ["CHECKLY_EMAIL", "E2E_BASE_URL", "STORYBOOK_API", "VITEST_POOL"]);
});

test("worktrees and python virtualenvs are skipped", () => {
  const dir = tree({ "a.js": "process.env.A", ".worktrees/x/a.js": "process.env.COPY", "env/pyvenv.cfg": "", "env/lib/x.py": 'os.getenv("VENV")' });
  assert.deepEqual([...scanProject(dir).usages.keys()], ["A"]);
});

test("comments and docstrings are not reads; line numbers stay put", () => {
  const js = "// process.env.OLD_KEY\n/* process.env.BLOCK\n */\nconst u = 'http://x'; process.env.REAL";
  assert.deepEqual(extractKeys(js, "a.ts").map((f) => [f.key, f.line]), [["REAL", 4]]);
  const py = '"""os.getenv("DOC")"""\n# os.getenv("OLD")\nx = "#"; os.getenv("REAL")';
  assert.deepEqual(extractKeys(py, "a.py").map((f) => [f.key, f.line]), [["REAL", 3]]);
  assert.deepEqual(keys("services:\n  # ${OLD}\n  api:\n    image: x:${TAG}  # ${NOTE}\n", "compose.yaml"), ["TAG"]);
});

test("writes and deletes are not reads", () => {
  const src = 'process.env.MOCK = "1";\nprocess.env.SEEN ??= "a";\ndelete process.env.GONE;\nif (process.env.CMP === "x") {}';
  assert.deepEqual(keys(src, "setup.ts"), ["CMP"]);
  assert.deepEqual(keys('os.environ["SET"] = "1"\ndel os.environ["DEL"]\nos.environ["READ"]', "a.py"), ["READ"]);
});

test("t3-env: runtimeEnv passes values through, the schema decides optionality", () => {
  const src = [
    'import { createEnv } from "@t3-oss/env-nextjs";',
    "export const env = createEnv({",
    "  server: {",
    "    PORT: z.coerce",
    "      .number()",
    "      .default(3000),",
    "    DB: z.string().url(),",
    "  },",
    "  runtimeEnv: { PORT: process.env.PORT, DB: process.env.DB },",
    "});",
  ].join("\n");
  assert.deepEqual(extractKeys(src, "env.ts").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["PORT?", "DB"]);
});

test("pydantic: Field( spread over lines", () => {
  const src = [
    "class Settings(BaseSettings):",
    "    api_key: str = Field(",
    '        description="the key",',
    "    )",
    "    debug: bool = Field(",
    "        default=False,",
    "    )",
  ].join("\n");
  assert.deepEqual(extractKeys(src, "settings.py").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["API_KEY", "DEBUG?"]);
});

test(".NET options classes: properties of a bound class are keys", () => {
  const files = {
    "api/Api.csproj": "<Project />",
    "api/Program.cs": [
      'builder.Services.Configure<JwtOptions>(builder.Configuration.GetSection("Jwt"));',
      "var smtp = builder.Configuration.GetSection(SmtpOptions.SectionName).Get<SmtpOptions>();",
      'builder.Services.AddOptions<CacheOptions>().BindConfiguration("Cache");',
    ].join("\n"),
    "api/Options.cs": [
      "public class JwtOptions",
      "{",
      '    public string Key { get; set; } = "";',
      '    public string Issuer { get; set; } = "shop";',
      "    public int Ttl { get; set; }",
      "    public string[] Audiences { get; set; } = [];",
      "}",
      "public sealed class SmtpOptions",
      "{",
      '    public const string SectionName = "Smtp";',
      "    [Required] public required string Host { get; init; }",
      "    public string? User { get; set; }",
      "}",
      "public record CacheOptions(string Url, int Minutes = 5);",
    ].join("\n"),
  };
  const scan = scanProject(tree(files));
  const got = [...scan.usages].map(([k, u]) => `${k}${u.every((x) => x.optional) ? "?" : ""}`).sort();
  assert.deepEqual(got, ["Cache__Minutes?", "Cache__Url", "Jwt__Issuer?", "Jwt__Key", "Jwt__Ttl?", "Smtp__Host", "Smtp__User?"]);
  // required properties must be documented; the rest are `defaulted`, which the CLI hides unless --optional
  assert.deepEqual(findings(files, "JWT__KEY=\nSMTP__HOST=\nCACHE__URL=\n").filter((f) => !f.startsWith("defaulted")), []);
  assert.deepEqual(findings(files, "").filter((f) => !f.startsWith("defaulted")), ["undocumented Cache__Url", "undocumented Jwt__Key", "undocumented Smtp__Host"]);
});

test(".NET options: [Required] on the lines above a property makes it required, however many attributes", () => {
  const files = {
    "Program.cs": 'builder.Services.Configure<QueueOptions>(builder.Configuration.GetSection("Queue"));',
    "QueueOptions.cs": [
      "public class QueueOptions",
      "{",
      "    [Required]",
      "    [Range(1, 50)]",
      "    public int Workers { get; set; }",
      '    [Range(1, 5)] [Display(Name = "Retries")] public int Retries { get; set; }',
      "    [Required, Url] public string Url { get; set; } = \"http://localhost\";",
      "}",
    ].join("\n"),
  };
  const scan = scanProject(tree(files));
  const got = [...scan.usages].map(([k, u]) => `${k}${u.every((x) => x.optional) ? "?" : ""}`).sort();
  assert.deepEqual(got, ["Queue__Retries?", "Queue__Url", "Queue__Workers"]);
});

test("pathological files are scanned in linear time: runs of [, x.y., generics, blank lines", () => {
  const big = 400_000;
  const cases = [
    ["a.cs", "[".repeat(big)],
    ["a.cs", "class A {\n" + "[]".repeat(big / 2) + "public string X { get; set; }\n}"],
    ["docker-compose.yml", "\n".repeat(big)],
    ["pyproject.toml", '"a['.repeat(big / 3)],
    ["a.cs", "x.y.".repeat(big / 4)],
    ["a.cs", ".GetValue<".repeat(big / 10)],
    ["a.ts", "<?php".repeat(big / 5)],
    ["a.ts", "GetValue<".repeat(big / 9)],
    ["a.svelte", "Configure<".repeat(big / 10)],
    ["a.svelte", "import{".repeat(big / 7)],
    ["a.ts", "import { a as ".repeat(big / 14)],
    ["a.ex", "aenv".repeat(big / 4)],
    ["a.rb", "%w[".repeat(big / 3)],
    ["a.rs", "#[arg(".repeat(big / 6)],
    ["a.rs", "#[arg(env = \"A\")]".repeat(big / 17)],
    ["a.cpp", "if (const a b = getenv(\"X\"".repeat(big / 26)],
    ["A.java", "@Value(\"${".repeat(big / 10)],
    ["application.yml", "a:\n ".repeat(big / 4)],
    ["a.js", "(/".repeat(big / 2)],
    ["a.go", ".BindEnv(\"a\", \"B\"".repeat(big / 18) + "\nviper.AutomaticEnv()"],
  ];
  for (const [file, text] of cases) {
    const start = performance.now();
    extractFile(text, file);
    // quadratic code took 15 s and more here; linear takes a few ms
    assert.ok(performance.now() - start < 1500, `${file} took ${Math.round(performance.now() - start)} ms`);
  }
});

test("appsettings.Development.json doesn't excuse a missing .env.example entry", () => {
  const files = {
    "Api.csproj": "<Project />",
    "appsettings.json": JSON.stringify({ Jwt: { Key: "" } }),
    "appsettings.Development.json": JSON.stringify({ Jwt: { Key: "dev-only" }, Feature: { On: true } }),
    "Program.cs": 'var k = config["Jwt:Key"];',
  };
  assert.deepEqual(findings(files, "Feature__On=\n"), ["undocumented Jwt__Key"]);
});

test(".env check matches .NET keys case-insensitively", () => {
  const scan = scanProject(tree({ "Program.cs": 'var k = config["Jwt:Key"];' }));
  const r = check({ example: parseEnv("JWT__KEY=\n"), exampleFile: ".env.example", env: parseEnv("Jwt__Key=x\n"), scan });
  assert.deepEqual(r, []);
  const missing = check({ example: parseEnv("JWT__KEY=\n"), exampleFile: ".env.example", env: parseEnv(""), scan });
  assert.deepEqual(missing.map((f) => `${f.severity} ${f.code}`), ["error missing"]);
});

test("tests are skipped unless asked; bin/ only next to a .NET project; anchored .gitignore rules", () => {
  const dir = tree({
    "a.js": "process.env.A",
    "test/setup.js": "process.env.T",
    "src/api.test.ts": "process.env.T2",
    "test_app.py": 'os.getenv("T3")',
    "Api.Tests/UnitTest1.cs": 'Environment.GetEnvironmentVariable("T4")',
    "bin/cli.js": "process.env.BIN_KEY",
    "api/Api.csproj": "<Project />",
    "api/bin/Debug/x.cs": 'Environment.GetEnvironmentVariable("BUILD")',
    "data/a.js": "process.env.ROOT_DATA",
    "pkg/data/a.js": "process.env.NESTED",
    ".gitignore": "/data/\n",
  });
  assert.deepEqual([...scanProject(dir).usages.keys()].sort(), ["A", "BIN_KEY", "NESTED"]);
  assert.deepEqual([...scanProject(dir, { includeTests: true }).usages.keys()].sort(), ["A", "BIN_KEY", "NESTED", "T", "T2", "T3", "T4"]);
});

test(".NET 8 AddOptionsWithValidateOnStart binds like AddOptions", () => {
  const files = {
    "Api.csproj": "<Project />",
    "Program.cs": 'builder.Services.AddOptionsWithValidateOnStart<JwtOptions>().BindConfiguration("Jwt");',
    "JwtOptions.cs": 'public class JwtOptions { public string Key { get; set; } = ""; }',
  };
  assert.deepEqual([...scanProject(tree(files)).usages.keys()], ["Jwt__Key"]);
});

test(".NET options: a nested class doesn't steal the outer class's properties", () => {
  const files = {
    "Api.csproj": "<Project />",
    "Program.cs": 'services.Configure<SmtpOptions>(config.GetSection("Smtp"));',
    "SmtpOptions.cs": [
      "public class SmtpOptions",
      "{",
      "    public class RetryOptions",
      "    {",
      "        public int Count { get; set; }",
      "    }",
      '    public const string Greeting = "{ not a brace }";',
      '    public string Host { get; set; } = "";',
      "}",
    ].join("\n"),
  };
  const scan = scanProject(tree(files));
  assert.deepEqual([...scan.usages.keys()], ["Smtp__Host"]);
  assert.equal(scan.usages.get("Smtp__Host")?.[0].line, 8);
});

test("an env alias inside a string is not a read; inside ${} it is", () => {
  const src = 'const env = process.env;\nconst file = "env.ts";\nconst note = `see env.md`;\nconst url = `${env.API_URL}/x`;\nenv.REAL';
  assert.deepEqual(keys(src, "config.ts"), ["API_URL", "REAL"]);
});

test("destructuring from an expression that merely starts with process.env is not a read", () => {
  const src = 'const { continent, region } =\n  process.env.VERCEL === "1" ? geo(req) : LOCAL;\nconst { A, B = 1 } = process.env;';
  assert.deepEqual(extractKeys(src, "a.ts").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["VERCEL", "A", "B?"]);
});

test("bundler internals (__NEXT_*, NEXT_RUNTIME) are ignored", () => {
  const dir = tree({ "vite.config.ts": "process.env.__NEXT_ROUTER_BASEPATH; process.env.NEXT_RUNTIME; process.env.API" });
  assert.deepEqual([...scanProject(dir).usages.keys()], ["API"]);
});

test("NestJS ConfigService: get with a default is optional, getOrThrow is required", () => {
  const src = [
    "this.configService.get<string>('SMTP_HOST', 'localhost');",
    "configService.getOrThrow('JWT_SECRET');",
    "this.configService.get<string>('API_KEY');",
    "this.configService.get<number>('PORT') ?? 3000;",
    "this.config.get('lower.path');",
  ].join("\n");
  assert.deepEqual(extractKeys(src, "mail.service.ts").map((f) => `${f.key}${f.optional ? "?" : ""}`), ["SMTP_HOST?", "JWT_SECRET", "API_KEY", "PORT?"]);
});

test("project env helpers are followed across files, also through another helper", () => {
  const files = {
    "lib/env.ts": [
      "export const env = <K extends EnvKey>(variable: K): EnvValue<K> => {",
      "  return process?.env?.[variable] as EnvValue<K>;",
      "};",
      "export const requireEnv = (variable: string, error?: Error) => {",
      "  const value = env(variable);",
      "  if (!value) throw error;",
      "  return value;",
      "};",
    ].join("\n"),
    "server/env.service.ts": [
      "export class EnvironmentService {",
      "  getAppSecret() { return this.getConfigValue('APP_SECRET'); }",
      "  getPort() { return this.getConfigValue('PORT', '3000'); }",
      "  private getConfigValue(key: string, defaultValue?: string): string {",
      "    return this.configService.get<string>(key) || defaultValue;",
      "  }",
      "}",
    ].join("\n"),
    "app/page.ts": "env('NEXT_PUBLIC_URL'); requireEnv('SIGNING_KEY', new Error('x')); t('NOT_A_HELPER');",
    "worker/settings.py": 'def setting(name, default=None):\n    return os.getenv(name, default)\n\nTOKEN = setting("BOT_TOKEN")\nTTL = setting("CACHE_TTL", 60)\n',
  };
  const scan = scanProject(tree(files));
  const got = [...scan.usages].map(([k, u]) => `${k}${u.every((x) => x.optional) ? "?" : ""}`).sort();
  assert.deepEqual(got, ["APP_SECRET", "BOT_TOKEN", "CACHE_TTL?", "NEXT_PUBLIC_URL", "PORT?", "SIGNING_KEY"]);
  assert.deepEqual(scan.dynamic, [], "reads inside a helper are resolved through its callers");
});

test("a documented key read only by tests is not unused", () => {
  const files = { "app.js": "process.env.A", "e2e/login.spec.ts": "process.env.E2E_USER", "test/helpers.js": "process.env.T" };
  assert.deepEqual(findings(files, "A=\nE2E_USER=\nT=\nLEFTOVER=\n"), ["unused LEFTOVER"]);
});

test("platform keys are ignored, app keys with the same prefix are not", () => {
  const files = { "app.js": "process.env.GITHUB_SHA; process.env.VERCEL_URL; process.env.HTTPS_PROXY; process.env.GITHUB_CLIENT_ID" };
  assert.deepEqual(findings(files, "GITHUB_CLIENT_ID=\nVERCEL_ENV=\nVERCEL_API_KEY=\n"), ["unused VERCEL_API_KEY"]);
});

test("a key named in a string literal counts as read", () => {
  const files = { "auth.ts": 'oauth(Auth0Provider, "AUTH0_CLIENT_ID");\nconst get = (name) => process.env[name];' };
  assert.deepEqual(findings(files, "AUTH0_CLIENT_ID=\nAUTH0_ISSUER=\n"), ["unused AUTH0_ISSUER"]);
});

test("compose $${X} is an escape, not interpolation", () => {
  assert.deepEqual(keys("command: sh -c 'echo $${DIR} $$FLAG ${REAL}'", "docker-compose.yml"), ["REAL"]);
});

test("pydantic: settings mixins inherited from another config class, AliasChoices", () => {
  const py = [
    "from pydantic import AliasChoices, Field",
    "from pydantic_settings import BaseSettings",
    "from .redis import RedisConfig",
    "class DatabaseConfig(BaseSettings):",
    "    DB_HOST: str",
    "class CeleryConfig(DatabaseConfig):",
    "    CELERY_BROKER_URL: str | None = Field(default=None)",
    "class CacheConfig(RedisConfig):",
    '    inner_url: str = Field(validation_alias=AliasChoices("EVENT_BUS_REDIS_URL", "PUBSUB_REDIS_URL"), default="")',
    "class Plain(object):",
    "    NOT_A_SETTING: str",
  ].join("\n");
  assert.deepEqual(keys(py, "configs/middleware.py"), ["DB_HOST", "CELERY_BROKER_URL", "EVENT_BUS_REDIS_URL"]);
});

test("a key documented as a commented-out line is not undocumented", () => {
  const files = { "app.js": "process.env.LOG_LEVEL; process.env.PORT; process.env.SECRET" };
  assert.deepEqual(findings(files, "PORT=3000\n# LOG_LEVEL=info\n# Note: SECRET is required\n"), ["undocumented SECRET"]);
});

test("commented-out keys: only UPPER_SNAKE assignments count, and only in the example", () => {
  const ex = parseEnv("# LOG_LEVEL=info\n# set mode=prod in cluster\n#export CACHE_TTL=60\n");
  assert.deepEqual([...(ex.commented?.keys() ?? [])], ["LOG_LEVEL", "CACHE_TTL"]);
  const scan = scanProject(tree({ "app.js": "process.env.LOG_LEVEL" }));
  // a commented key in the example is optional: not missing from .env, and .env's own comments change nothing
  const got = check({ example: ex, exampleFile: ".env.example", env: parseEnv("# LOG_LEVEL=debug\n"), scan }).map((f) => `${f.code} ${f.key}`);
  assert.deepEqual(got, []);
});

test("a key set in .env and commented out in the example is not extra (Laravel's # DB_HOST=127.0.0.1)", () => {
  const example = parseEnv("DB_CONNECTION=sqlite\n# DB_HOST=127.0.0.1\n# DB_PORT=3306\n");
  const env = parseEnv("DB_CONNECTION=mysql\nDB_HOST=db\nDB_PORT=3306\nANILIBRIA_URL=x\n");
  assert.deepEqual(check({ example, exampleFile: ".env.example", env }).map((f) => `${f.code} ${f.key}`), ["extra ANILIBRIA_URL"]);
});

test("monorepo: keys read by workspace packages the app depends on are used", () => {
  const dir = tree({
    "package.json": JSON.stringify({ private: true, workspaces: ["apps/*", "packages/*"] }),
    "apps/web/package.json": JSON.stringify({ name: "web", dependencies: { "@acme/email": "workspace:*", next: "15" } }),
    "apps/web/app.ts": "process.env.DATABASE_URL",
    "packages/email/package.json": JSON.stringify({ name: "@acme/email", dependencies: { "@acme/env": "workspace:*" } }),
    "packages/email/send.ts": "process.env.SMTP_HOST",
    "packages/env/package.json": JSON.stringify({ name: "@acme/env" }),
    "packages/env/index.ts": "process.env.RESEND_API_KEY",
    "packages/billing/package.json": JSON.stringify({ name: "@acme/billing" }),
    "packages/billing/index.ts": "process.env.STRIPE_KEY",
  });
  const scan = scanProject(join(dir, "apps/web"));
  assert.deepEqual(scan.workspaces.sort(), ["../../packages/email", "../../packages/env"]);
  const example = parseEnv("DATABASE_URL=\nSMTP_HOST=\nRESEND_API_KEY=\nSTRIPE_KEY=\n");
  assert.deepEqual(check({ example, exampleFile: ".env.example", scan }).map((f) => `${f.code} ${f.key}`), ["unused STRIPE_KEY"]);
});

test("monorepo: pnpm-workspace.yaml", () => {
  const dir = tree({
    "pnpm-workspace.yaml": "packages:\r\n  - 'apps/*'\r\n  # shared code\r\n  - \"packages/**\"\r\n",
    "apps/api/package.json": JSON.stringify({ name: "api", dependencies: { "@acme/db": "workspace:^" } }),
    "packages/infra/db/package.json": JSON.stringify({ name: "@acme/db" }),
    "packages/infra/db/index.ts": "process.env.DATABASE_URL",
  });
  assert.ok(scanProject(join(dir, "apps/api")).workspaceKeys.has("DATABASE_URL"));
});

test("monorepo: a shared package only excuses unused keys, it never adds undocumented ones", () => {
  const dir = tree({
    "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
    "apps/api/package.json": JSON.stringify({ name: "api", dependencies: { "@acme/lib": "workspace:*" } }),
    "apps/api/main.ts": "process.env.API_PORT",
    "packages/lib/package.json": JSON.stringify({ name: "@acme/lib" }),
    "packages/lib/web-only.ts": "process.env.NEXT_PUBLIC_WEBAPP_URL; process.env.STRIPE_SECRET",
  });
  const scan = scanProject(join(dir, "apps/api"));
  const got = check({ example: parseEnv("API_PORT=\nSTRIPE_SECRET=\n"), exampleFile: ".env.example", scan }).map((f) => `${f.code} ${f.key}`);
  assert.deepEqual(got, []);
});

test("a commented-out key documents a .NET key whatever its case", () => {
  const files = { "App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>", "Program.cs": 'var k = config["Jwt:Key"];' };
  assert.deepEqual(findings(files, "# JWT__KEY=dev\n"), []);
});

test("only the interpreter's own PYTHON variables are ignored", () => {
  const files = { "app.py": 'os.environ["PYTHONUNBUFFERED"]\nos.environ["PYTHON_SANDBOX_URL"]' };
  assert.deepEqual(findings(files, ""), ["undocumented PYTHON_SANDBOX_URL"]);
});

test("class-validator env classes: fields are keys, defaults and @IsOptional make them optional project-wide", () => {
  const files = {
    "src/config/config-variables.ts": [
      "export class ConfigVariables {",
      "  @ConfigVariablesMetadata({",
      "    group: ConfigVariablesGroup.SERVER_CONFIG,",
      "    description: 'Reserved subdomains',",
      "  })",
      "  @IsOptional()",
      "  ADDITIONAL_RESERVED_SUBDOMAINS: string[];",
      "",
      "  @IsString()",
      "  APP_SECRET: string;",
      "",
      "  @ValidateIf((env) => env.IS_BILLING_ENABLED === true)",
      "  BILLING_STRIPE_API_KEY: string;",
      "",
      "  LOGGER_IS_BUFFER_ENABLED = true;",
      "  CALENDAR_BOOKING_PAGE_ID?: string;",
      "}",
    ].join("\n"),
    "src/domain.service.ts": "this.twentyConfigService.get('ADDITIONAL_RESERVED_SUBDOMAINS'); this.twentyConfigService.get('APP_SECRET');",
    "src/retry.service.ts": "export class RetryService {\n  readonly MAX_RETRIES = 3;\n}",
  };
  const scan = scanProject(tree(files));
  const got = [...scan.usages].map(([k, u]) => `${k}${u.every((x) => x.optional) ? "?" : ""}`).sort();
  assert.deepEqual(got, ["ADDITIONAL_RESERVED_SUBDOMAINS?", "APP_SECRET", "BILLING_STRIPE_API_KEY?", "CALENDAR_BOOKING_PAGE_ID?", "LOGGER_IS_BUFFER_ENABLED?"]);
});

test("NestJS docs' EnvironmentVariables class", () => {
  const src = "class EnvironmentVariables {\n  @IsEnum(Environment)\n  NODE_ENV: Environment;\n\n  @IsNumber()\n  @Min(0)\n  PORT: number;\n}";
  assert.deepEqual(keys(src, "env.validation.ts"), ["NODE_ENV", "PORT"]);
});

test("a JS regex literal with // in it doesn't hide the rest of the line", () => {
  const files = {
    "a.js": [
      String.raw`const isUrl = /https?:\/\//.test(x); const key = process.env.API_KEY;`,
      "const half = a / b; // process.env.COMMENTED",
      "const re = /[/]/; const t = process.env.TOKEN;",
    ].join("\n"),
  };
  assert.deepEqual(findings(files, ""), ["undocumented API_KEY", "undocumented TOKEN"]);
});

test('this.get("X") in another file is not a call to an env helper named get', () => {
  const files = {
    "src/config.ts": 'export function get(name: string) { return process.env[name]; }\nexport const db = get("DATABASE_URL");',
    "src/feature.ts": 'export class Flags { on() { return this.get("FEATURE_NAME"); } }',
    "src/settings.ts": "class Settings {\n  get(key) { return process.env[key]; }\n  port() { return this.get(\"PORT\"); }\n}",
  };
  assert.deepEqual(findings(files, ""), ["undocumented DATABASE_URL", "undocumented PORT"]);
});

test("a commented-out .NET key in its own case documents it: # Jwt__Key=, # AllowedHosts=*", () => {
  const ex = parseEnv("# Jwt__Key=dev\n# AllowedHosts=*\n# Note: set Mode=prod\n# Default = 5\n");
  assert.deepEqual([...(ex.commented?.keys() ?? [])], ["Jwt__Key", "AllowedHosts"]);
  const files = { "App.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>', "Program.cs": 'var k = config["Jwt:Key"];' };
  assert.deepEqual(findings(files, "# Jwt__Key=dev\n"), []);
});
