#!/usr/bin/env node
// @ts-check
import { appendFileSync } from "node:fs";
import { run } from "../src/cli.js";

try {
  process.exitCode = run(process.argv.slice(2), {
    out: (s) => process.stdout.write(s + "\n"),
    err: (s) => process.stderr.write(s + "\n"),
    cwd: process.cwd(),
    color: Boolean(process.stdout.isTTY) && !("NO_COLOR" in process.env),
    githubActions: process.env.GITHUB_ACTIONS === "true",
    githubOutput: process.env.GITHUB_OUTPUT ? (s) => appendFileSync(String(process.env.GITHUB_OUTPUT), s + "\n") : undefined,
  });
} catch (e) {
  // exit 1 means "problems found"; a crash must not look like that to CI
  process.stderr.write(`envsonar: internal error: ${e instanceof Error ? e.message : String(e)}\n`);
  if (process.env.ENVSONAR_DEBUG) process.stderr.write(`${e instanceof Error ? e.stack : ""}\n`);
  process.exitCode = 2;
}
