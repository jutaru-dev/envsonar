import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { escapeData, escapeProperty, run, visible } from "../src/cli.js";

const SECRET = "FAKE_SECRET_DO_NOT_LEAK_42";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "envsonar-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function cli(argv, cwd, extra = {}) {
  const out = [];
  const err = [];
  const code = run(argv, { out: (s) => out.push(s), err: (s) => err.push(s), cwd, color: false, ...extra });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("code and .env.example in sync → exit 0", () => {
  const dir = project({ "app.js": "process.env.A\nprocess.env.B", ".env.example": "A=\nB=\n" });
  const r = cli([], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 files scanned · 2 keys in code · 2 in \.env\.example/);
  assert.match(r.out, /✓ all in sync/);
});

test("undocumented key → error at the usage, unused key → warning", () => {
  const dir = project({ "src/app.js": "\nprocess.env.REDIS_URL\nprocess.env.A", "lib.py": 'os.getenv("REDIS_URL")', ".env.example": "A=\nOLD=\n" });
  const r = cli([], dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ REDIS_URL\s+used in code, missing from \.env\.example\s+lib\.py:1 \(\+1\)/);
  assert.match(r.out, /! OLD\s+documented but never read in code\s+\.env\.example:2/);
  assert.match(r.out, /1 error, 1 warning · run envsonar --fix to add 1 key/);
});

test(".env is checked when present: missing, empty, extra", () => {
  const dir = project({ "a.js": "process.env.A\nprocess.env.B\nprocess.env.C", ".env.example": "A=\nB=\nC=\n", ".env": `A=${SECRET}\nC=\nD=x\n` });
  const r = cli([], dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /✗ B\s+not set in \.env\s+\.env\.example:2/);
  assert.match(r.out, /! C\s+is empty\s+\.env:2/);
  assert.match(r.out, /! D\s+not documented in \.env\.example\s+\.env:3/);
  assert.ok(r.out.indexOf("✗") < r.out.indexOf("!"), "errors are listed first");
});

test("warnings pass, --strict and config strict fail them", () => {
  const dir = project({ "a.js": "process.env.A", ".env.example": "A=\nUNUSED=\n" });
  assert.equal(cli([], dir).code, 0);
  assert.equal(cli(["--strict"], dir).code, 1);
  writeFileSync(join(dir, ".envsonarrc.json"), '{ "strict": true }');
  assert.equal(cli([], dir).code, 1);
});

test("--fix appends undocumented keys with where they are read, then passes", () => {
  const dir = project({ "a.js": "process.env.A\nprocess.env.NEW_KEY", ".env.example": "A=" });
  const r = cli(["--fix"], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /added 1 key to \.env\.example: NEW_KEY/);
  assert.equal(readFileSync(join(dir, ".env.example"), "utf8"), "A=\n# added by envsonar\n# read in a.js:2\nNEW_KEY=\n");
  assert.equal(cli([], dir).code, 0, "the fixed file passes the check");
  assert.match(cli(["--fix"], dir).out, /already documents every key/);
});

test("--fix on a read-only .env.example → exit 2 with a message, no stack trace", () => {
  const dir = project({ "a.js": "process.env.NEW_KEY", ".env.example": "A=\n" });
  chmodSync(join(dir, ".env.example"), 0o444);
  try {
    const r = cli(["--fix"], dir);
    assert.equal(r.code, 2, r.out);
    assert.match(r.err, /cannot write \.env\.example \(E(?:ACCES|PERM)\)/);
  } finally {
    chmodSync(join(dir, ".env.example"), 0o644);
  }
});

test("files over 2 MB are a skipped warning in every format, an error with --strict", () => {
  const dir = project({ "a.js": "process.env.A", "big.js": `process.env.HIDDEN\n${"x".repeat(2 * 1024 * 1024)}`, ".env.example": "A=\n" });
  const r = cli([], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /!\s+not scanned: over 2 MB\s+big\.js$/m);
  assert.match(cli(["--list"], dir).out, /not scanned: 1 file — big\.js \(over 2 MB\)/);
  const report = JSON.parse(cli(["--json"], dir).out);
  assert.deepEqual(report.skipped, [{ file: "big.js", reason: "too big" }]);
  assert.deepEqual(report.findings.map((f) => [f.severity, f.code, f.file]), [["warning", "skipped", "big.js"]]);
  assert.match(cli(["--format", "github"], dir).out, /^::warning file=big\.js,title=envsonar skipped::not scanned: over 2 MB$/m);
  const strict = cli(["--strict"], dir);
  assert.equal(strict.code, 1, strict.out);
  assert.match(strict.out, /✗\s+not scanned: over 2 MB\s+big\.js$/m);
});

test("unreadable files are reported, the rest is still checked", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const dir = project({ "a.js": "process.env.A", "secret.py": 'os.getenv("B")', ".env.example": "A=\n" });
  chmodSync(join(dir, "secret.py"), 0o000);
  try {
    const r = cli([], dir);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /!\s+not scanned: unreadable\s+secret\.py$/m);
  } finally {
    chmodSync(join(dir, "secret.py"), 0o644);
  }
});

test("UTF-16 sources with a BOM are decoded", () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('os.getenv("LE_KEY")', "utf16le")]);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('os.getenv("BE_KEY")', "utf16le").swap16()]);
  const dir = project({ "le.py": le, "be.py": be, ".env.example": "LE_KEY=\nBE_KEY=\n" });
  const r = cli([], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 keys in code/);
});

test("--fix --optional writes keys with a default commented out, so an empty value can't override the default", () => {
  const dir = project({ "a.js": "process.env.A\nprocess.env.PORT ?? 3000", ".env.example": "" });
  assert.equal(cli(["--fix", "--optional"], dir).code, 0);
  assert.equal(readFileSync(join(dir, ".env.example"), "utf8"), "# added by envsonar\n# read in a.js:1\nA=\n# read in a.js:2 (has a default)\n# PORT=\n");
  assert.equal(cli(["--optional"], dir).code, 0, "the commented-out key documents it");
  assert.match(cli(["--fix", "--optional"], dir).out, /already documents every key/);
});

test("--fix creates .env.example when there is none", () => {
  const dir = project({ "a.js": "process.env.B\nprocess.env.A" });
  assert.equal(cli([], dir).code, 2);
  assert.match(cli([], dir).err, /\.env\.example not found — run "envsonar --fix"/);
  assert.equal(cli(["--fix"], dir).code, 0);
  assert.equal(readFileSync(join(dir, ".env.example"), "utf8"), "# added by envsonar\n# read in a.js:2\nA=\n# read in a.js:1\nB=\n");
});

test("--list prints every key with its first usage", () => {
  const dir = project({ "b.js": "process.env.ZED\nprocess.env.ALPHA", "c.js": "process.env.ALPHA" });
  const r = cli(["--list"], dir);
  assert.equal(r.code, 0);
  assert.match(r.out, /ALPHA\s+b\.js:2 \(\+1\)\n\s+ZED\s+b\.js:1/);
  assert.deepEqual(Object.keys(JSON.parse(cli(["--list", "--json"], dir).out).keys), ["ALPHA", "ZED"]);
});

test("--json is valid and complete", () => {
  const dir = project({ "a.js": "process.env.A\nprocess.env.B", ".env.example": "A=\n" });
  const r = cli(["--json"], dir);
  const report = JSON.parse(r.out);
  assert.equal(r.code, 1);
  assert.equal(report.ok, false);
  assert.equal(report.scannedFiles, 1);
  assert.deepEqual(report.findings.map((f) => [f.code, f.key, f.file, f.line]), [["undocumented", "B", "a.js", 2]]);
});

test("GitHub annotations: explicit flag and auto-detected", () => {
  const dir = project({ "src/a.js": "process.env.B", ".env.example": "OLD=\n" });
  const r = cli(["--format", "github"], dir);
  assert.match(r.out, /^::error file=src\/a\.js,line=1,title=envsonar undocumented::B used in code/m);
  assert.match(r.out, /^::warning file=\.env\.example,line=1,title=envsonar unused::OLD/m);
  assert.match(cli([], dir, { githubActions: true }).out, /^::error /m);
  assert.doesNotMatch(cli([], dir).out, /::error/);
});

test("GitHub annotations: a file name can't rewrite the line, title or command", () => {
  // the PR author names the files; `,` and `=` would add properties, `%` would decode into something else
  const dir = project({ "y,line=999,title=FAKE%0A.js": "process.env.B", ".env.example": "" });
  const line = cli(["--format", "github"], dir).out.split("\n").find((l) => l.startsWith("::error"));
  assert.equal(line, "::error file=y%2Cline=999%2Ctitle=FAKE%250A.js,line=1,title=envsonar undocumented::B used in code, missing from .env.example");
  // names Windows can't create, checked on the helpers: a newline must not start a new `::` command
  assert.equal(escapeProperty("a.js\n::warning::x"), "a.js%0A%3A%3Awarning%3A%3Ax");
  assert.equal(escapeData("100%\r\nok"), "100%25%0D%0Aok");
  assert.equal(visible("a\n::error::x.js"), "a\\x0a::error::x.js");
});

test("--no-code compares only the env files", () => {
  const dir = project({ "a.js": "process.env.NOT_DOCUMENTED", ".env.example": "A=\n", ".env": "A=1\n" });
  assert.equal(cli(["--no-code"], dir).code, 0);
  assert.equal(cli([], dir).code, 1);
});

test("directory argument, custom paths, ignore flags, package.json config", () => {
  const dir = project({
    "app/src/a.js": "process.env.A\nprocess.env.SKIP_ME",
    "app/legacy/b.js": "process.env.LEGACY",
    "app/config/example.env": "A=\n",
    "app/package.json": JSON.stringify({ name: "x", envsonar: { example: "config/example.env", ignore: ["legacy"] } }),
  });
  const r = cli(["app", "--ignore-key", "SKIP_*"], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /in app\/config\/example\.env/);
});

test("paths in reports are relative to where envsonar runs, for annotations to land", () => {
  const dir = project({ "apps/api/src/a.js": "process.env.NEW", "apps/api/.env.example": "" });
  const r = cli(["apps/api", "--format", "github"], dir);
  assert.match(r.out, /^::error file=apps\/api\/src\/a\.js,line=1,/m);
  assert.match(cli(["apps/api", "--list"], dir).out, /NEW\s+apps\/api\/src\/a\.js:1/);
});

test("--env given explicitly must exist", () => {
  const dir = project({ ".env.example": "A=\n" });
  const r = cli(["--env", ".env.ci", "--no-code"], dir);
  assert.equal(r.code, 2);
  assert.match(r.err, /\.env\.ci not found/);
});

test("secret values never appear in any output", () => {
  const dir = project({
    "a.js": "process.env.A\nprocess.env.Q",
    ".env.example": "A=\nB=\n",
    ".env": `A=${SECRET}\nA=${SECRET}\nZ=${SECRET}\nbroken ${SECRET}\n`,
  });
  for (const argv of [[], ["--json"], ["--strict"], ["--format", "github"], ["--list"], ["--fix"]]) {
    const r = cli(argv, dir);
    assert.ok(!r.out.includes(SECRET) && !r.err.includes(SECRET), `leaked with ${argv.join(" ") || "no flags"}`);
  }
  assert.ok(!readFileSync(join(dir, ".env.example"), "utf8").includes(SECRET));
});

test("bad usage and bad config → exit 2", () => {
  const dir = project({ ".env.example": "A=\n" });
  assert.equal(cli(["--nope"], dir).code, 2);
  assert.equal(cli(["a", "b"], dir).code, 2);
  assert.equal(cli(["--format", "xml"], dir).code, 2);
  assert.equal(cli(["missing-dir"], dir).code, 2);
  writeFileSync(join(dir, ".envsonarrc.json"), "{ nope");
  assert.match(cli([], dir).err, /invalid config in \.envsonarrc\.json/);
  for (const [config, message] of [
    [{ ignoreKeys: "ABC" }, /"ignoreKeys" must be an array of strings, got "ABC"/],
    [{ ignore: ["a", 1] }, /"ignore" must be an array of strings/],
    [{ includeTests: "no" }, /"includeTests" must be a boolean, got "no"/],
    [{ example: 42 }, /"example" must be a string, got 42/],
  ]) {
    writeFileSync(join(dir, ".envsonarrc.json"), JSON.stringify(config));
    const r = cli([], dir);
    assert.equal(r.code, 2, JSON.stringify(config));
    assert.match(r.err, message);
  }
  rmSync(join(dir, ".envsonarrc.json"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ envsonar: { strict: "true" } }));
  assert.match(cli([], dir).err, /invalid config in package\.json: "strict" must be a boolean/);
});

test("keys with a default in code are hidden until --optional", () => {
  const dir = project({ "a.js": "process.env.A\nconst port = process.env.PORT ?? 3000", ".env.example": "A=\n" });
  const r = cli([], dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 key with a default in code not in \.env\.example — show with --optional/);
  const all = cli(["--optional"], dir);
  assert.equal(all.code, 0, "defaulted keys are warnings");
  assert.match(all.out, /! PORT\s+has a default in code/);
  cli(["--fix", "--optional"], dir);
  assert.match(readFileSync(join(dir, ".env.example"), "utf8"), /# read in a\.js:2 \(has a default\)\n# PORT=\n/);
});

test("dynamic reads are listed, not guessed", () => {
  const dir = project({ "a.js": "process.env.A\nconst v = process.env[name]", ".env.example": "A=\n" });
  assert.match(cli([], dir).out, /1 dynamic read can't be checked: a\.js:2/);
  assert.equal(JSON.parse(cli(["--json"], dir).out).dynamic[0].expr, "process.env[name]");
});

test("the bin works end to end and sets the exit code", () => {
  const dir = project({ "a.js": "process.env.A\nprocess.env.B", ".env.example": "A=\n" });
  const bin = fileURLToPath(new URL("../bin/envsonar.js", import.meta.url));
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.GITHUB_ACTIONS;
  const r = spawnSync(process.execPath, [bin], { cwd: dir, encoding: "utf8", env });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /B\s+used in code/);
});

test("--include-tests and config includeTests scan test files", () => {
  const dir = project({ "app.js": "process.env.A", "app.test.js": "process.env.T", ".env.example": "A=\n" });
  assert.equal(cli([], dir).code, 0);
  assert.match(cli(["--include-tests"], dir).out, /✗ T\s+used in code/);
  writeFileSync(join(dir, ".envsonarrc.json"), JSON.stringify({ includeTests: true }));
  assert.equal(cli([], dir).code, 1);
});

test("step outputs are written once per check run, not for --list", () => {
  const dir = project({ "app.js": "process.env.A\nprocess.env.B", ".env.example": "A=\nOLD=\n" });
  const outputs = [];
  const r = cli(["--format", "github"], dir, { githubOutput: (s) => outputs.push(s) });
  assert.equal(r.code, 1);
  assert.deepEqual(outputs, ["errors=1\nwarnings=1"]);
  cli(["--list"], dir, { githubOutput: (s) => outputs.push(s) });
  assert.equal(outputs.length, 1);
});

test("a project outside the current dir is reported with absolute paths, not ../../..", () => {
  const dir = project({ "a.js": "process.env.NEW", ".env.example": "" });
  const elsewhere = project({});
  const r = cli([dir, "--no-color"], elsewhere);
  const abs = join(dir, "a.js").split(sep).join("/");
  assert.ok(r.out.includes(`${abs}:1`), r.out);
  assert.ok(!r.out.includes("../"), r.out);
});

test("a key filled into another value (${HOST}) is used, not unused", () => {
  const dir = project({ "a.js": "process.env.S3_URL\nprocess.env.WS_URL", ".env.example": "HOST=http://localhost\nS3_URL=${HOST}:4566\nWS_URL=$HOST:3002\nSELF=${SELF}\n" });
  const r = cli([], dir);
  assert.doesNotMatch(r.out, /HOST\s+documented but never read/);
  assert.match(r.out, /SELF\s+documented but never read/);
});

test("keys used only by a shell entrypoint or a Ruby word list aren't unused; Rails reads SECRET_KEY_BASE", () => {
  const dir = project({
    ".env.example": "SMTPD_PORT=\nIG_VERIFY_TOKEN=\nSECRET_KEY_BASE=\nSTALE_KEY=\n",
    "docker/run.sh": 'if [ ! -z $SMTPD_PORT ]; then ./manage.py smtpd --port ${SMTPD_PORT}; fi\n',
    "app/hooks.rb": "%w[IG_VERIFY_TOKEN OTHER_TOKEN].any? { |k| ENV[k] == token }\n",
    Gemfile: "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n",
  });
  const r = JSON.parse(cli(["--json"], dir).out);
  assert.deepEqual(r.findings.map((f) => `${f.code} ${f.key}`), ["unused STALE_KEY"]);
});

const unusedOnly = (files) => JSON.parse(cli(["--json"], project(files)).out).findings.map((f) => `${f.code} ${f.key}`);

test("Spring Boot relaxed binding: properties, @ConfigurationProperties and the framework's own keys aren't unused", () => {
  const findings = unusedOnly({
    ".env.example": "SPRING_DATASOURCE_URL=\nAPP_JWT_SECRET=\nAPP_MAIL_HOST=\nMYSERVICE_BASEURL=\nSTALE_KEY=\n",
    "pom.xml": "<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>",
    "src/main/resources/application.yml": "app:\n  jwt:\n    secret: dev-only\nmy-service:\n  base-url: http://localhost\n",
    "src/main/java/MailProps.java": '@ConfigurationProperties(prefix = "app.mail")\npublic class MailProps { String host; }',
  });
  assert.deepEqual(findings, ["unused STALE_KEY"]);
  assert.deepEqual(
    unusedOnly({ ".env.example": "SERVER_PORT=\nSTALE_KEY=\n", "build.gradle.kts": 'plugins { id("org.springframework.boot") version "3.3.0" }' }),
    ["unused STALE_KEY"],
  );
  // without Spring Boot, SERVER_PORT isn't explained by anything
  assert.deepEqual(unusedOnly({ ".env.example": "SERVER_PORT=\n", "build.gradle.kts": 'dependencies { implementation("com.google.guava:guava:33.0") }' }), ["unused SERVER_PORT"]);
});

test("Viper AutomaticEnv with or without a prefix, BindEnv names; Rust config crate and envconfig prefixes", () => {
  const go = 'viper.SetEnvPrefix("myapp")\nviper.AutomaticEnv()\nviper.BindEnv("db.host", "DATABASE_HOST")\nport := viper.GetInt("port")';
  assert.deepEqual(unusedOnly({ ".env.example": "MYAPP_PORT=\nDATABASE_HOST=\nSTALE_KEY=\n", "main.go": go }), ["unused STALE_KEY"]);
  const bare = 'viper.AutomaticEnv()\nurl := viper.GetString("redis.url")';
  assert.deepEqual(unusedOnly({ ".env.example": "REDIS_URL=\nSTALE_KEY=\n", "main.go": bare }), ["unused STALE_KEY"]);
  const rust = 'let s = Config::builder().add_source(Environment::with_prefix("APP").separator("__")).build()?;';
  assert.deepEqual(unusedOnly({ ".env.example": "APP__DATABASE__URL=\nSTALE_KEY=\n", "src/main.rs": rust }), ["unused STALE_KEY"]);
  assert.deepEqual(unusedOnly({ ".env.example": "SHOP_PORT=\nSTALE_KEY=\n", "main.go": 'envconfig.Process("shop", &cfg)' }), ["unused STALE_KEY"]);
  // a settings macro that builds the variable name from the field (Vaultwarden)
  const fields = "make_config! {\n  mail {\n    /// Port |> SMTP port\n    smtp_port: u16, true, def, 587;\n  },\n}";
  const macro = `macro_rules! make_config { ($name:ident, $ty:ident) => { get_env(pastey::paste!(stringify!([<$name:upper>]))) }; }\n${fields}`;
  assert.deepEqual(unusedOnly({ ".env.example": "SMTP_PORT=\nSTALE_KEY=\n", "src/config.rs": macro }), ["unused STALE_KEY"]);
  assert.deepEqual(unusedOnly({ ".env.example": "SMTP_PORT=\n", "src/config.rs": fields }), ["unused SMTP_PORT"]);
  // a BindEnv name is a read like any other: --list shows it
  const listed = JSON.parse(cli(["--list", "--json"], project({ "main.go": go })).out).keys;
  assert.ok(listed.DATABASE_HOST);
});
