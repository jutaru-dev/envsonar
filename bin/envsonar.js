#!/usr/bin/env node
// @ts-check
import { run } from "../src/cli.js";

process.exitCode = run(process.argv.slice(2), {
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
  cwd: process.cwd(),
  color: Boolean(process.stdout.isTTY) && !("NO_COLOR" in process.env),
  githubActions: process.env.GITHUB_ACTIONS === "true",
});
