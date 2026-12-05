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

test("Python reads through an alias of os.environ", () => {
  const src = 'env = dict(os.environ)\nport = int(env.get("WEB_PORT", 8080))\ntoken = env["BOT_TOKEN"]\nos.getenv(name)';
  const r = extractFile(src, "config.py");
  assert.deepEqual(r.found.map((f) => [f.key, Boolean(f.optional)]), [["WEB_PORT", true], ["BOT_TOKEN", false]]);
  assert.deepEqual(r.dynamic.map((d) => d.expr), ["getenv(name)"]);
});

test("JS: aliases, envalid, zod and t3-env schemas, SvelteKit $env", () => {
  assert.deepEqual(keys("const env = process.env;\nenv.API_URL; env['TOKEN']; env.hasOwnProperty('x')", "a.ts").sort(), ["API_URL", "TOKEN"]);
  assert.deepEqual(keys("cleanEnv(process.env, {\n  PORT: port({ default: 3000 }),\n  DB_URL: url(),\n})", "env.ts"), ["PORT", "DB_URL"]);
  const zod = "const schema = z.object({\n  DATABASE_URL: z.string().url(),\n  LOG_LEVEL: z.string().default('info'),\n});\nexport const env = schema.parse(process.env);";
  assert.deepEqual(extractKeys(zod, "env.ts").map((f) => [f.key, Boolean(f.optional)]), [["DATABASE_URL", false], ["LOG_LEVEL", true]]);
  assert.deepEqual(keys("const s = z.object({ NOT_ENV: z.string() })", "schema.ts"), [], "zod alone is not an env schema");
  assert.deepEqual(keys("import { PUBLIC_API } from '$env/static/public';\nimport { env } from '$env/dynamic/private';\nenv.SECRET", "+page.server.ts"), ["PUBLIC_API", "SECRET"]);
});

test("defaults: ??, ||, Python and PHP second argument, compose :-", () => {
  const opt = (text, file) => extractKeys(text, file).map((f) => `${f.key}${f.optional ? "?" : ""}`);
  assert.deepEqual(opt("process.env.A ?? 1; process.env.B || 2; f(process.env.C, process.env.D)", "a.js"), ["A?", "B?", "C", "D"]);
  assert.deepEqual(opt('os.getenv("A", "x")\nos.getenv("B")\nos.getenv("C") or "y"', "a.py"), ["A?", "B", "C?"]);
  assert.deepEqual(opt("env('A', 'x'); env('B');", "config/app.php"), ["A?", "B"]);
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

test("Laravel: framework config keys are not reported as unused", () => {
  const files = { "composer.json": JSON.stringify({ require: { "laravel/framework": "^11.0" } }), "config/app.php": "'name' => env('APP_NAME', 'Laravel'),", "artisan": "" };
  assert.deepEqual(findings(files, "APP_NAME=\nAPP_KEY=\nDB_PASSWORD=\nMAIL_MAILER=\nSTRIPE_SECRET=\n"), ["unused STRIPE_SECRET"]);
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

test("worktrees and python virtualenvs are skipped", () => {
  const dir = tree({ "a.js": "process.env.A", ".worktrees/x/a.js": "process.env.COPY", "env/pyvenv.cfg": "", "env/lib/x.py": 'os.getenv("VENV")' });
  assert.deepEqual([...scanProject(dir).usages.keys()], ["A"]);
});
