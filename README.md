<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/jutaru-dev/envsonar/main/assets/banner-dark.svg">
    <img src="https://raw.githubusercontent.com/jutaru-dev/envsonar/main/assets/banner-light.svg" alt="envsonar: catches the env vars your code reads but .env.example forgot, and knows which ones your framework reads for you" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jutaru-dev/envsonar"><img src="https://img.shields.io/npm/v/@jutaru-dev/envsonar?color=13b28c&label=npm" alt="npm version"></a>
  <a href="https://github.com/jutaru-dev/envsonar/releases/latest"><img src="https://img.shields.io/github/v/release/jutaru-dev/envsonar?color=13b28c&label=release" alt="latest release"></a>
  <a href="https://github.com/marketplace/actions/envsonar"><img src="https://img.shields.io/badge/GitHub%20Action-Marketplace-13b28c?logo=githubactions&logoColor=white" alt="GitHub Marketplace"></a>
  <a href="https://github.com/jutaru-dev/envsonar/actions/workflows/ci.yml"><img src="https://github.com/jutaru-dev/envsonar/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <img src="https://img.shields.io/badge/dependencies-0-13b28c" alt="zero dependencies">
  <img src="https://img.shields.io/badge/node-%E2%89%A520-13b28c" alt="node 20 or newer">
  <img src="https://img.shields.io/badge/license-MIT-13b28c" alt="MIT license">
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=ts,js,py,java,kotlin,scala,cs,go,php,ruby,rust,cpp,swift,dart,elixir&perline=15" alt="TypeScript, JavaScript, Python, Java, Kotlin, Scala, C#, Go, PHP, Ruby, Rust, C++, Swift, Dart, Elixir" height="40">
  <br>
  <sub>Reads 14 languages and the frameworks around them: Next.js, Vite, NestJS, ASP.NET Core, Spring Boot, Laravel, Rails, pydantic-settings, Docker Compose and more.</sub>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#in-ci">GitHub Action</a> ·
  <a href="#what-it-understands">What it understands</a> ·
  <a href="https://github.com/jutaru-dev/envsonar/releases">Releases</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/jutaru-dev/envsonar/main/assets/demo.svg" alt="envsonar on a monorepo: two keys missing from .env.example, one documented key nobody reads" width="100%">
</p>

Checking `.env.example` against the code isn't a new idea, and the simple version is easy: grep for `process.env.X` and `os.getenv("X")`. The trouble is that real projects mostly don't read config that way. ASP.NET Core turns `config["Jwt:Key"]` into `Jwt__Key`. pydantic-settings derives names from class fields. A zod schema parses `process.env` in one place. The postgres image reads `POSTGRES_PASSWORD` and the OpenAI SDK reads `OPENAI_API_KEY` without a single line of your code naming them.

A grep-only check misses the first group and calls the second one "unused". After a week of false alarms people switch it off. envsonar is built around that problem: it understands how each stack reads configuration, so what it reports is worth fixing.

## What that means on a real project

The demo above is [`examples/demo`](https://github.com/jutaru-dev/envsonar/tree/main/examples/demo): a Next.js app, an ASP.NET Core API, a Python worker and a compose file sharing one `.env.example`.

| | a scan that only finds direct reads | envsonar |
| --- | --- | --- |
| missing from `.env.example` | `STRIPE_SECRET_KEY`, `REDIS_URL` | `STRIPE_SECRET_KEY`, `WORKER_QUEUE_URL` |
| documented but "unused" | 8 keys, 7 of them wrong | `LEGACY_FLAG` |
| why | can't see the zod schema, .NET config, pydantic fields, the SDKs or the postgres image | reads all of them; `REDIS_URL` has a fallback in code, so it's a note, not an error |

Before release it was also run on two private production projects, an ASP.NET Core + Next.js + compose app and a Python bot: zero false alarms between code and `.env.example`, and two real undocumented keys found.

## Quick start

```sh
npx @jutaru-dev/envsonar            # check the current project
npx @jutaru-dev/envsonar --fix      # add what's missing to .env.example (creates it if needed)
npx @jutaru-dev/envsonar --list     # every variable the code reads, and where
```

Node.js 20 or newer. No install step and no config needed. `--fix` writes each key with an empty value and a comment saying where it's read:

```sh
# added by envsonar
# read in apps/web/src/app/api/checkout/route.ts:3
STRIPE_SECRET_KEY=
```

## Install

No install is needed to try it: `npx @jutaru-dev/envsonar` downloads the latest release and runs it. To keep a fixed version in a project:

```sh
npm install --save-dev @jutaru-dev/envsonar   # then "env:check": "envsonar" in package.json scripts
npm install --global @jutaru-dev/envsonar     # or once for the whole machine: envsonar in any project
```

On GitHub, add the [Action](#in-ci) to a workflow: `uses: jutaru-dev/envsonar@v0` always runs the newest 0.x release. Every version, with what changed, is on the [releases page](https://github.com/jutaru-dev/envsonar/releases); envsonar is published to npm from CI with [provenance](https://docs.npmjs.com/generating-provenance-statements), so npm shows which commit and workflow built it.

## What it checks

| | | |
| --- | --- | --- |
| ✗ | `undocumented` | read in code, not in `.env.example` |
| ✗ | `missing` | in `.env.example`, not set in `.env` and the code needs it (only when `.env` exists) |
| ! | `unused` | in `.env.example`, but nothing reads it: not your code, not a framework, SDK or image, not another value (`URL=${HOST}:3000`) |
| ! | `defaulted` | read with a fallback (`?? "x"`, `getenv("X", 1)`, `${X:-1}`), not in `.env.example`; hidden unless `--optional` |
| ! | `empty` · `extra` · `duplicate` | in `.env`: empty value, key not documented, key defined twice |
| ✗ | `syntax` | a line in either file that isn't `KEY=VALUE` |
| ! | `skipped` | a source file envsonar couldn't read (over 2 MB, no permission), so its keys aren't checked |

Errors fail the run; `--strict` makes warnings fail too. Reports contain key names, files and line numbers only. **Values are never printed**, so the output is safe in public CI logs.

## What it understands

| Stack | Reads it picks up |
| --- | --- |
| **JS / TS** | `process.env.X`, `process.env["X"]`, `import.meta.env.X` (also with `?.`), `Bun.env`, `Deno.env.get`, `const { X, Y = 1 } = process.env ?? {}`, `const env = process.env; env.X`, a parameter `(env: NodeJS.ProcessEnv)` or `(env = process.env)`, and a module that exports the environment (`export default process.env`, `module.exports = process.env`) read through its import in other files; **NestJS** `configService.get("X", default)` / `getOrThrow("X")` |
| **env schemas** | zod objects passed to `parse(process.env)` (fields wrapped in a helper or using a schema named in the same file included), `@t3-oss/env` `createEnv`, envalid `cleanEnv`, also when a formatter wraps them over several lines; `.default()` / `.optional()` count as fallbacks, `runtimeEnv` doesn't override them; class-validator env classes (`class EnvironmentVariables`, `class ConfigVariables`), where `?`, a default value, `@IsOptional()` or `@ValidateIf()` make a field optional. A schema decides for the whole project: `configService.get("PORT")` elsewhere doesn't make a defaulted key required |
| **SvelteKit · Vite** | `import { X } from "$env/static/private"`, `$env/dynamic`, `%VITE_X%` in `index.html` |
| **ASP.NET Core** | `config["Jwt:Key"]` → `Jwt__Key`, `GetValue<T>()`, `GetConnectionString("Db")` → `ConnectionStrings__Db`; options classes bound with `Configure<JwtOptions>(GetSection("Jwt"))`, `GetSection("Jwt").Get<T>()` or `AddOptions<T>()` / `AddOptionsWithValidateOnStart<T>()` + `BindConfiguration("Jwt")` → one key per property, required unless it has a real default; keys with a value in `appsettings.json` don't need a `.env` entry (`appsettings.Development.json` doesn't count, production won't have it); names match case-insensitively, as .NET does |
| **Python** | `os.getenv`, `os.environ[...]`, `.get` / `.setdefault`, aliases such as `env = dict(os.environ)`; **pydantic-settings** fields with `env_prefix`, `alias` and `AliasChoices`, including mixins that inherit another settings class |
| **Go** | `os.Getenv`, `os.LookupEnv`, struct tags `env:"X"` (caarlos0/env) and `envconfig:"X"`; **Viper** `BindEnv("key", "X")`, and with `AutomaticEnv()` the keys under `SetEnvPrefix("app")` or the env form of each `viper.Get("db.host")`; envconfig's `Process("app", &cfg)` prefix |
| **PHP / Laravel** | `env("X", default)`, `getenv`, `$_ENV`; in `config/*.php` a stock driver key with no default (`env('POSTMARK_TOKEN')`) is optional, your own `env('STRIPE_SECRET_KEY')` is required; keys the framework and its packages read from their own config |
| **Java · Kotlin · Scala** | `System.getenv("X")`, `System.getenv().get("X")`, `getOrDefault("X", …)` and Kotlin `?: "default"` (optional), Scala `sys.env("X")`, `sys.env.get` / `getOrElse`; **Typesafe Config** (Akka, Play) `${X}` and `${?X}` in `application.conf`; **Spring Boot, Quarkus, Micronaut** `${X}` and `${X:default}` in `application*.properties` / `application*.yml` / `bootstrap*`, `@Value("${X}")`. Lowercase `${app.name}` is a property, not a variable. **Relaxed binding**: with Spring Boot in `pom.xml` / `build.gradle`, `SPRING_*`, `SERVER_*`, `LOGGING_*`, the env form of every property in `application.yml` (`app.jwt.secret` → `APP_JWT_SECRET`) and keys under a top-level `@ConfigurationProperties("app.mail")` prefix are never reported as unused; Quarkus and Micronaut likewise |
| **C · C++** | `getenv`, `std::getenv`, `secure_getenv`, `_wgetenv`, `_dupenv_s`, `getenv_s`, Windows `GetEnvironmentVariable`, Qt `qgetenv` / `qEnvironmentVariable`; a read the code tests first (`if (const char* v = getenv("X"))`, `getenv("X") ? … : …`) is optional |
| **Swift · Dart · Elixir** | `ProcessInfo.processInfo.environment["X"]`, Vapor `Environment.get("X")`; `Platform.environment['X']`, flutter_dotenv `dotenv.env['X']` / `dotenv.get`, `String.fromEnvironment` (`--dart-define-from-file=.env`); `System.get_env("X")`, `System.fetch_env!`, and helpers such as `get_var_from_path_or_env(dir, "X")`. A `??`, `\|\|`, `fallback:`, `defaultValue:` or second argument makes the key optional |
| **Ruby · Rails** | `ENV["X"]`, `ENV.fetch`, also inside ERB in `config/*.yml` and `.erb` views; names in a `%w[SMTP_HOST SMTP_PORT]` list count as used; keys Rails, Action Mailbox and Puma read on their own (`SECRET_KEY_BASE`, `RAILS_*`) |
| **Rust** | `env::var`, `dotenvy::var`, `env!`, `option_env!`, `var("X")` after `use std::env::var`; **clap** `#[arg(long, env = "X")]`, optional with a default or an `Option<…>` / `bool` field; `.ok()`, `.is_ok()`, `.unwrap_or(…)` make a read optional; the **config** crate's `Environment::with_prefix("APP")` and Figment's `Env::prefixed("APP_")` cover every key under the prefix |
| **Prisma** | `env("DATABASE_URL")` in `schema.prisma` and `prisma.config.ts` |
| **Docker Compose** | `${X}`, `${X:-default}`, `${X:?error}`, nested `${A:-${B}}`, `$X` (`$${X}` is an escape and is skipped); `$X` in shell scripts (`docker/run.sh`, `entrypoint.sh`) counts as a use; `environment:` entries supply the app with values |
| **your own helpers** | `env("X")`, `requireEnv("X")`, `this.getConfigValue("X", fallback)`, Python `setting("X", default)`: any JS/TS or Python function that reads the variable named by its first parameter, directly or through another helper, wherever it is defined in the project |

### Variables nobody's code names

Some variables are read by a dependency or a container, not by you. envsonar finds the dependency in `package.json`, `pyproject.toml` / `requirements*.txt`, `composer.json`, `*.csproj` or the compose `image:`, and stops calling its variables unused. The run header says what it found: `also read by: Next.js, OpenAI SDK, postgres image`.

Covered now: Next.js, Nuxt, Auth.js, Prisma, OpenAI, Anthropic, Google AI, AWS, Google Cloud / Firebase, Sentry, libpq (`PG*`), Vercel Postgres / KV / Blob, Upstash Redis and QStash, Vercel AI Gateway, dotenvx, Django, Laravel (with the keys of its unpublished default config) and Laravel Scout / Reverb / Sanctum / AI / Cashier / Telescope / Passport / Horizon / Pulse / Nightwatch, Debugbar, Ignition, MailerSend for Laravel, ASP.NET Core, Docker Compose, and the postgres, mysql, mariadb, mongo, redis, rabbitmq, minio, pgadmin, keycloak, clickhouse, elasticsearch, mssql, grafana, mailpit and n8n images. The whole list is one readable file, [`src/profiles.js`](https://github.com/jutaru-dev/envsonar/blob/main/src/profiles.js); adding a stack is a three-line PR.

### What it doesn't guess

- **Dynamic reads** such as `process.env[name]` or `os.getenv(key)` can't be resolved statically. envsonar lists them with their locations (`1 dynamic read can't be checked: src/config.ts:12`) instead of silently skipping them.
- Comments and docstrings are skipped, and so are writes such as `process.env.X = "1"` in a setup file. Tests (`test/`, `__tests__/`, `*.test.ts`, `test_*.py`, `*_test.go`, `*.Tests` projects) aren't scanned: they set and mock variables the app itself doesn't need. A documented key that only tests read still counts as used. `--include-tests` scans tests as app code.
- It reads source with patterns, not a full parser per language. A documented key whose name appears as a string anywhere in the code (`oauth(Auth0Provider, "AUTH0_CLIENT_ID")`) isn't called unused, since some table or helper probably reads it. Something it still misses can go to `--ignore-key`.
- In a monorepo (npm, yarn, pnpm or bun workspaces), run it per app. The workspace packages the app depends on, directly or through each other, are read too: a key `apps/web/.env.example` documents and only `packages/email` reads is used. The run header lists them: `workspace packages: ../../packages/email`.
- A `.env.example` line commented out, `# LOG_LEVEL=info`, documents an optional key: it's not undocumented, and `.env` doesn't need it.
- Kubernetes manifests, Terraform and CI workflow files aren't scanned yet.

## In CI

As a GitHub Action, no Node setup or install step needed:

```yaml
# .github/workflows/env.yml
name: env
on: [pull_request]
jobs:
  envsonar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: jutaru-dev/envsonar@v0   # or pin a release, @v0.4.2, or a full commit SHA
        # with:
        #   path: apps/api        # project directory, default "."
        #   args: --strict        # any CLI flags
```

The action runs the check once and exposes `errors` and `warnings` counts as step outputs. Any other CI, or a pinned npm version:

```yaml
      - run: npx @jutaru-dev/envsonar@0.4.2
```

On GitHub Actions the findings also become annotations on the lines that caused them: the `STRIPE_SECRET_KEY` error shows up right on `route.ts:3` in the pull request diff. Elsewhere use `--format github` to force it, or `--json` for your own tooling.

`.env` is usually not in CI, so only the code ↔ `.env.example` checks run there. To check a committed env file too, pass it: `--env .env.ci`.

## Options

| | |
| --- | --- |
| `envsonar [dir]` | project to check (default: current directory); for a monorepo, run it per app: `envsonar apps/api` |
| `--fix` | add undocumented keys to `.env.example`, creating the file if needed |
| `--optional` | also report (and `--fix`) keys that have a fallback in code; `--fix` writes them commented out, `# PORT=`, since an empty `PORT=` copied to `.env` would override `?? 3000` or `os.getenv("PORT", "3000")` |
| `--list` | print every variable the code reads, bound config sections and dynamic reads |
| `--example <path>` | default `.env.example` |
| `--env <path>` | default `.env`; checked only if it exists, unless you pass this flag |
| `--no-code` | don't scan source, only compare `.env` with `.env.example` |
| `--ignore <dir>` | skip a directory (repeatable). `node_modules`, build output (`bin`/`obj` next to a `.csproj`), virtualenvs, worktrees and plain dirs from `.gitignore` are skipped already |
| `--include-tests` | also scan test files and directories |
| `--ignore-key <KEY>` | skip a key; `PREFIX_*` works (repeatable). OS, CI and platform variables (`PATH`, `CI`, `GITHUB_SHA`, `VERCEL_URL`, `HTTP_PROXY`, …) are skipped already and never reported; your own `GITHUB_CLIENT_ID` or `VERCEL_API_KEY` are checked |
| `--strict` | warnings fail the run too |
| `--json` | machine-readable report |
| `--format <pretty\|github>` | `github` prints workflow annotations (automatic on GitHub Actions) |
| `--no-color` | also respects `NO_COLOR` |

The same settings can live in `.envsonarrc.json` or under `"envsonar"` in `package.json`:

```json
{
  "envsonar": {
    "example": "config/.env.example",
    "ignore": ["legacy"],
    "ignoreKeys": ["INTERNAL_*"],
    "includeTests": false,
    "optional": true
  }
}
```

**Exit codes:** `0` clean · `1` errors found · `2` bad usage, unreadable file, or no `.env.example` (run `--fix` to create one).

## From code

```js
import { scanProject, parseEnv, check } from "@jutaru-dev/envsonar";
import { readFileSync } from "node:fs";

const scan = scanProject(".");
const findings = check({
  example: parseEnv(readFileSync(".env.example", "utf8")),
  exampleFile: ".env.example",
  scan,
});
```

`findings` is an array of `{ severity, code, key, file, line, message }`. `scan.usages` maps every key to the places it's read. Type declarations ship with the package.

## Tested on real projects

Before a release, envsonar runs on a corpus of 58 open-source repositories, and the results are compared with what a broad search of the code finds, and with the previous version. The list, each repository pinned to the commit it was checked at, is [`scripts/corpus.json`](scripts/corpus.json), and `node scripts/corpus.js <dir>` reruns it. The corpus is a test bed: none of these projects uses or endorses envsonar.

| Stack | Projects |
| --- | --- |
| JS / TS | cal.com, Twenty, Formbricks, Documenso, Dub, Docmost, Hoppscotch, Immich, Outline, Ghost, Medusa, Novu, n8n, LibreChat, Lobe Chat, Budibase, Infisical, Rallly, Linkwarden, Taxonomy, Vercel Commerce |
| Python | Dify, Open WebUI, Saleor, Healthchecks, paperless-ngx, Mealie, full-stack-fastapi-template |
| PHP / Laravel | BookStack, Firefly III, Monica, Koel |
| Java · Kotlin · Scala | Kestra, Dependency-Track, Halo, Tolgee, Appsmith, Lichess |
| C# / .NET | Bitwarden server, Kavita |
| Go | pocket-id, ntfy, Shiori, Hatchet, memos |
| Rust | vaultwarden, lldap, Lemmy, Firezone |
| Ruby / Rails | Mastodon, Chatwoot |
| C / C++ | llama.cpp, Neovim |
| Swift · Dart · Elixir | Swift Package Index, Lichess mobile, Spotube, Plausible, Livebook |

Runs on it found and fixed crashes on unusual files, regular expressions that slowed down on long lines, and reads envsonar didn't know yet (clap `env = "X"` attributes, Rails ERB config, Spring `${X}`), each now covered by a test.

### Fixes merged upstream

Some of what it found was worth sending back:

- [outline/outline#14933](https://github.com/outline/outline/pull/14933): nine options the code reads were missing from `.env.sample`, including OIDC discovery and custom SMTP servers.
- [koel/koel#3143](https://github.com/koel/koel/pull/3143): `.env.example` listed five `SQS_*` names that nothing reads; the queue config reads others.

## Alternatives

There are plenty of tools around `.env` files; pick the one that matches the job.

- [dotenv-linter](https://github.com/dotenv-linter/dotenv-linter): style and syntax of `.env` files themselves.
- [envalid](https://github.com/af/envalid), [@t3-oss/env](https://github.com/t3-oss/t3-env): validate variables at runtime. envsonar reads their schemas, so the two work together.
- [dotenvx](https://github.com/dotenvx/dotenvx): encrypted `.env` files.
- [envsleuth](https://pypi.org/project/envsleuth), [dotenv-scan](https://dev.to/flyingsquirrel0419/i-got-tired-of-deploying-broken-configs-so-i-built-dotenv-scan-47lb), [env-check](https://github.com/SemTiOne/env-check): also compare code with `.env.example`. envsleuth has SARIF output.

envsonar's focus is a mixed-stack repository and few false alarms: framework-specific config reads, implicit consumers, and defaults told apart from required keys.

## Contributing

envsonar is young, and it gets better mostly from real projects. If it reports a key that is fine or misses one your code reads, please [open an issue](https://github.com/jutaru-dev/envsonar/issues/new/choose) with the few lines that read it: wrong results are the bugs that matter most here and are usually fixed within a day or two.

Pull requests are very welcome, small ones too: a false alarm in your stack, a framework envsonar doesn't know yet, a clearer sentence. [CONTRIBUTING.md](CONTRIBUTING.md) shows where things are and how to add a read pattern.

```sh
node --test                        # the whole suite, no install needed
npm install && npm run typecheck   # types; npm pack / publish build types/ first
```

## License

MIT © Jutaru
