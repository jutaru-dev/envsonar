# Contributing

Pull requests are welcome, small ones included. Fixing a false alarm in your own stack, teaching envsonar a framework it doesn't know yet, or improving a sentence in the README are all real contributions.

## Getting started

```sh
git clone https://github.com/jutaru-dev/envsonar
cd envsonar
node --test        # runs everything, no install needed
```

The code is plain JavaScript with JSDoc types and no runtime dependencies. `npm install && npm run typecheck` checks the types.

## Where things are

- `src/scan.js` finds the variables code reads. Each language is an entry in `LANGUAGES`: a file test, comment style and regular expressions. Framework-specific logic (zod schemas, pydantic-settings, ASP.NET options) lives in the `*Extra` functions next to it.
- `src/profiles.js` lists what frameworks, SDKs and Docker images read on their own.
- `src/check.js` compares the keys with `.env.example` and `.env`.
- `src/cli.js` is the command line, `action.yml` the GitHub Action.

## Adding a read pattern

1. Add a test to `test/scan.test.js` with code that should be found and code that shouldn't (a comment, a lowercase property, a similar-looking call).
2. Add the pattern. Keep expressions linear: no nested quantifiers like `[\w.]*` followed by something that can also match `.`, because scans run on every file in a repository. `test/frameworks.test.js` has timing tests for long pathological inputs; add one if your pattern has a repeated group.
3. Mention the new read in the "What it understands" table in the README.

## Reporting a wrong result

Open an issue with the few lines of code that read the variable and what envsonar printed. Please never paste real values from `.env`.

## Style

Conventional Commits (`fix:`, `feat:`, `docs:`), one change per pull request. Write comments only where the code can't say it itself.

## Releases (maintainer)

Bump the version in `package.json`, `src/cli.js` and the README's `npx` line, commit, and push `main`. The `release` workflow sees a version npm doesn't have yet, runs the tests, publishes through trusted publishing, tags `vX.Y.Z`, moves `v0` and creates the GitHub Release. A push without a version change releases nothing. If a run fails half-way, fix it and push again, or run the workflow by hand: every step skips what is already done.
