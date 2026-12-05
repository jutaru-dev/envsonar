import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv } from "../src/parse.js";

const values = (text) => Object.fromEntries([...parseEnv(text).entries].map(([k, e]) => [k, e.value]));

test("plain, exported, quoted and empty values", () => {
  assert.deepEqual(
    values(`# comment
A=1
export B=two
C="quoted value"
D='single # not a comment'
E=
F=bare # inline comment
`),
    { A: "1", B: "two", C: "quoted value", D: "single # not a comment", E: "", F: "bare" },
  );
});

test("double quotes support escapes, other quotes stay literal", () => {
  assert.deepEqual(values(String.raw`A="line1\nline2"
B='raw\n'
C="say \"hi\""`), { A: "line1\nline2", B: String.raw`raw\n`, C: 'say "hi"' });
});

test("multi-line quoted value keeps its lines and the next key still parses", () => {
  const parsed = parseEnv(`KEY="-----BEGIN-----
abc
-----END-----"
NEXT=ok`);
  assert.equal(parsed.entries.get("KEY")?.value, "-----BEGIN-----\nabc\n-----END-----");
  assert.deepEqual(parsed.entries.get("KEY") && [parsed.entries.get("KEY").line, parsed.entries.get("KEY").endLine], [1, 3]);
  assert.equal(parsed.entries.get("NEXT")?.value, "ok");
});

test("CRLF line endings and BOM", () => {
  assert.deepEqual(values("﻿A=1\r\nB=2\r\n"), { A: "1", B: "2" });
});

test("reports malformed lines instead of throwing", () => {
  const { errors, entries } = parseEnv(`GOOD=1
not a pair
1BAD=2
OPEN="never closed`);
  assert.deepEqual(errors.map((e) => e.line), [2, 3, 4]);
  assert.deepEqual([...entries.keys()], ["GOOD"]);
});

test("duplicates are listed with every line, the last value wins", () => {
  const parsed = parseEnv("A=1\nB=2\nA=3\n");
  assert.deepEqual(parsed.duplicates, [{ key: "A", lines: [1, 3] }]);
  assert.equal(parsed.entries.get("A")?.value, "3");
});

test("escaped backslash before n is not a newline", () => {
  assert.equal(parseEnv('DIR="C:\\new"').entries.get("DIR")?.value, "C:\new");
  assert.equal(parseEnv('MSG="a\nb"').entries.get("MSG")?.value, "a\nb");
});
