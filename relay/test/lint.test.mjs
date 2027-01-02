import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkEncodingAndEol,
  lintWorkerSource,
  lintRelay,
} from "../scripts/lint.mjs";

const relayDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("relay lint passes on current repository", () => {
  const { errors, checkedJsFiles } = lintRelay(relayDir);
  assert.deepEqual(errors, []);
  assert.ok(checkedJsFiles >= 3);
});

test("lintWorkerSource catches unguarded ctx.waitUntil and fetch without redirect manual", () => {
  const badWaitUntil = "function f(ctx, work) {\n  ctx.waitUntil(work);\n}\n";
  const waitErrors = lintWorkerSource(badWaitUntil, "worker.js");
  assert.equal(waitErrors.length, 1);
  assert.match(waitErrors[0], /ctx\.waitUntil/);

  const goodWaitUntil = "function f(ctx, work) {\n  ctx?.waitUntil?.(work);\n}\n";
  assert.deepEqual(lintWorkerSource(goodWaitUntil, "worker.js"), []);

  const badFetch = 'async function g(url) {\n  return fetch(url, { method: "POST" });\n}\n';
  const fetchErrors = lintWorkerSource(badFetch, "worker.js");
  assert.equal(fetchErrors.length, 1);
  assert.match(fetchErrors[0], /redirect: "manual"/);

  const goodFetch =
    'export default {\n  async fetch(req) {\n    return fetch(req.url, { method: "POST", redirect: "manual" });\n  },\n};\n';
  assert.deepEqual(lintWorkerSource(goodFetch, "worker.js"), []);
});

test("checkEncodingAndEol flags UTF-8 BOM and CRLF", () => {
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("ok\n")]);
  assert.ok(checkEncodingAndEol("bom.js", bom).some((e) => e.includes("BOM")));

  const crlf = Buffer.from("line1\r\nline2\r\n");
  assert.ok(checkEncodingAndEol("crlf.js", crlf).some((e) => e.includes("CRLF")));

  assert.deepEqual(checkEncodingAndEol("clean.js", Buffer.from("line1\nline2\n")), []);
});
