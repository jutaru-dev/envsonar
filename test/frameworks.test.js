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
