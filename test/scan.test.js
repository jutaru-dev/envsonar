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

const reads = (text, file) => extractKeys(text, file).map((k) => `${k.key}${k.optional ? "?" : ""}`);

test("Java / Kotlin: System.getenv, getOrDefault, Spring @Value, Kotlin ?:", () => {
  const java = [
    'String a = System.getenv("DB_URL");',
    'String b = System.getenv().get("API_KEY");',
    'String c = System.getenv().getOrDefault("PORT", "8080");',
    '@Value("${JWT_SECRET}") private String jwt;',
    '@Value("${MAIL_HOST:localhost}") private String mail;',
    '@Value("${app.name}") private String name;',
    '// System.getenv("COMMENTED")',
  ].join("\n");
  assert.deepEqual(reads(java, "App.java"), ["DB_URL", "API_KEY", "PORT?", "JWT_SECRET", "MAIL_HOST?"]);
  const wrapped = [
    'int n = Integer.parseInt(requireNonNullElse(System.getenv("BATCH_SIZE"), "100"));',
    'Optional.ofNullable(System.getenv("PLUGINS_PATH")).map(Paths::get);',
    'boolean ci = System.getenv("RUN_SLOW") != null;',
  ].join("\n");
  assert.deepEqual(reads(wrapped, "Bench.java"), ["BATCH_SIZE?", "PLUGINS_PATH?", "RUN_SLOW?"]);
  assert.deepEqual(reads('val a = System.getenv("TOKEN")\nval b = System.getenv("LEVEL") ?: "info"\nval c: String? = System.getenv("PORT")\nSystem.getenv("HOOK")?.let { send(it) }', "Main.kt"), ["TOKEN", "LEVEL?", "PORT?", "HOOK?"]);
});

test("Spring, Quarkus and Micronaut config files: ${VAR} and ${VAR:default}", () => {
  const props = "spring.datasource.url=${DB_URL}\nserver.port=${PORT:8080}\napp.name=${app.title}\n# secret=${COMMENTED}";
  assert.deepEqual(reads(props, "application.properties"), ["DB_URL", "PORT?"]);
  assert.deepEqual(reads("spring:\n  mail:\n    password: ${MAIL_PASSWORD}", "application-prod.yml"), ["MAIL_PASSWORD"]);
  assert.deepEqual(reads("url: ${DB_URL}", "config.yml"), [], "only application*/bootstrap* files are Spring config");
});

test("C / C++: getenv variants, guarded reads are optional", () => {
  const src = [
    'const char* a = getenv("DATA_DIR");',
    'auto b = std::getenv("API_TOKEN");',
    'if (const char* v = std::getenv("LOG_LEVEL")) level = v;',
    'int port = getenv("PORT") ? atoi(getenv("PORT")) : 8080;',
    'QString q = qEnvironmentVariable("QT_KEY", "x");',
    'QByteArray r = qgetenv("QT_RAW");',
    '_dupenv_s(&buf, &len, "WIN_DIR");',
    'GetEnvironmentVariableW(L"WIN_HOME", buf, 260);',
    'secure_getenv("SECURE_KEY");',
    'obj.getenv("NOT_A_READ");',
    '/* getenv("COMMENTED") */ char c = \'"\';',
    'getenv("AFTER_CHAR");',
  ].join("\n");
  assert.deepEqual(reads(src, "main.cpp"), ["DATA_DIR", "API_TOKEN", "LOG_LEVEL?", "PORT?", "QT_KEY?", "QT_RAW", "WIN_DIR", "WIN_HOME", "SECURE_KEY", "AFTER_CHAR"]);
  assert.deepEqual(reads('char *h = getenv("HOST_NAME");', "util.c"), ["HOST_NAME"]);
});

test("Scala and HOCON: sys.env, ${?X} overrides", () => {
  assert.deepEqual(reads('val a = sys.env("DB_URL")\nval b = sys.env.get("TOKEN")\nval c = sys.env.getOrElse("PORT", "9000")', "Main.scala"), ["DB_URL", "TOKEN?", "PORT?"]);
  assert.deepEqual(reads('db.url = ${DB_URL}\ndb.user = ${?DB_USER}\nhttp.port = ${http.default}\n# key = ${COMMENTED}', "application.conf"), ["DB_URL", "DB_USER?"]);
  assert.deepEqual(reads("x = ${DB_URL}", "nginx.conf"), []);
});

test("Swift: ProcessInfo, Vapor Environment.get, ?? defaults", () => {
  const src = [
    'let a = ProcessInfo.processInfo.environment["API_KEY"]!',
    'let b = ProcessInfo.processInfo.environment["LOG_LEVEL"] ?? "info"',
    'let c = Environment.get("DATABASE_URL")',
    'let d = Environment.get("PORT") ?? "8080"',
    '// Environment.get("COMMENTED")',
  ].join("\n");
  assert.deepEqual(reads(src, "configure.swift"), ["API_KEY", "LOG_LEVEL?", "DATABASE_URL", "PORT?"]);
});

test("Dart / Flutter: Platform.environment, flutter_dotenv, fromEnvironment", () => {
  const src = [
    "final a = Platform.environment['API_URL'];",
    "final b = Platform.environment['MODE'] ?? 'dev';",
    "final c = dotenv.env['SUPABASE_KEY'];",
    "final d = dotenv.get('SENTRY_DSN', fallback: '');",
    "final e = dotenv.maybeGet('FLAG');",
    "const f = String.fromEnvironment('BACKEND_URL');",
    "const g = bool.fromEnvironment('DEBUG_MENU', defaultValue: false);",
  ].join("\n");
  assert.deepEqual(reads(src, "main.dart"), ["API_URL", "MODE?", "SUPABASE_KEY", "SENTRY_DSN?", "FLAG?", "BACKEND_URL", "DEBUG_MENU?"]);
});

test("Elixir: System.get_env, fetch_env!, defaults", () => {
  const src = [
    'secret = System.fetch_env!("SECRET_KEY_BASE")',
    'host = System.get_env("PHX_HOST") || "example.com"',
    'port = String.to_integer(System.get_env("PORT", "4000"))',
    'url = System.get_env("DATABASE_URL")',
    'case System.fetch_env("SMTP_HOST") do',
    '# System.get_env("COMMENTED")',
  ].join("\n");
  assert.deepEqual(reads(src, "config/runtime.exs"), ["SECRET_KEY_BASE", "PHX_HOST?", "PORT?", "DATABASE_URL", "SMTP_HOST?"]);
});

test("Rust: clap env attributes, var() after use std::env::var, .ok() is optional", () => {
  const src = [
    "use std::env::var;",
    "#[derive(Parser)]",
    "struct Cli {",
    '    #[arg(long, env = "DATABASE_URL")]',
    "    database_url: String,",
    '    #[arg(long, env = "LISTEN_PORT", default_value_t = 8080)]',
    "    port: u16,",
    "    #[clap(",
    "        long,",
    '        env = "SMTP_HOST",',
    "    )]",
    "    /// SMTP server",
    "    pub smtp_host: Option<String>,",
    '    #[arg(long, env = "VERBOSE")]',
    "    verbose: bool,",
    '    #[arg(long, help = "no env here")]',
    "    other: String,",
    "}",
    'let skip = var("SKIP_HASH_CHECK").is_ok();',
    'let key = var("SECRET_KEY");',
    'let t = std::env::var("TIMEOUT").ok();',
  ].join("\n");
  assert.deepEqual(reads(src, "main.rs"), ["DATABASE_URL", "LISTEN_PORT?", "SMTP_HOST?", "VERBOSE?", "SKIP_HASH_CHECK?", "SECRET_KEY", "TIMEOUT?"]);
  assert.deepEqual(reads('let x = var("NOT_ENV");', "lib.rs"), [], "a bare var() without the import is someone else's function");
});

test("ERB in Rails YAML config and views", () => {
  const yml = "production:\n  host: <%= ENV.fetch('POSTGRES_HOST') { 'localhost' } %>\n  password: <%= ENV['POSTGRES_PASSWORD'] %>\n  # url: <%= ENV['COMMENTED'] %>";
  assert.deepEqual(reads(yml, "database.yml"), ["POSTGRES_HOST?", "POSTGRES_PASSWORD"]);
  assert.deepEqual(reads("<meta content=\"<%= ENV['IOS_APP_ID'] %>\">", "site.html.erb"), ["IOS_APP_ID"]);
});

test("Elixir project helpers around the environment", () => {
  const src = 'secret = get_var_from_path_or_env(config_dir, "SECRET_KEY_BASE")\nselfhost = get_bool_from_path_or_env(config_dir, "SELFHOST", true)\nx = Application.get_env(:app, :key)';
  assert.deepEqual(reads(src, "runtime.exs"), ["SECRET_KEY_BASE", "SELFHOST?"]);
});
