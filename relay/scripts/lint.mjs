import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const JS_EXTENSIONS = new Set([".js", ".mjs"]);
const TEXT_EXTENSIONS = new Set([".js", ".mjs", ".json", ".example"]);
const RELAY_DIRS = ["src", "test", "scripts"];

export function checkEncodingAndEol(filePath, buf) {
  const errors = [];
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    errors.push(`${filePath}: UTF-8 BOM is not allowed`);
  }
  if (buf.includes(0x0d)) {
    errors.push(`${filePath}: CR/CRLF line endings are not allowed (use LF)`);
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    errors.push(`${filePath}: invalid UTF-8`);
  }
  return errors;
}

export function checkJsSyntax(filePath) {
  const res = spawnSync(process.execPath, ["--check", filePath], {
    encoding: "utf-8",
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "syntax check failed").trim();
    return `${filePath}: ${detail}`;
  }
  return null;
}

function findMatchingDelimiter(source, startIdx, openChar, closeChar) {
  let depth = 0;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = startIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function lintWorkerSource(source, label = "src/worker.js") {
  const errors = [];
  const lines = source.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    if (/\bctx\.waitUntil\s*\(/.test(lines[i])) {
      errors.push(
        `${label}:${i + 1}: unguarded ctx.waitUntil(); use ctx?.waitUntil?.()`,
      );
    }
  }

  const fetchCallRe = /\bfetch\s*\(/g;
  let match;
  while ((match = fetchCallRe.exec(source)) !== null) {
    const prefix = source.slice(Math.max(0, match.index - 24), match.index);
    if (/\basync\s+$/.test(prefix) || /\.\s*$/.test(prefix)) {
      continue;
    }
    const openParen = source.indexOf("(", match.index);
    const closeParen = findMatchingDelimiter(source, openParen, "(", ")");
    const lineNum = source.slice(0, match.index).split("\n").length;
    if (closeParen === -1) {
      errors.push(`${label}:${lineNum}: unclosed fetch() call`);
      continue;
    }
    const callText = source.slice(openParen, closeParen + 1);
    if (!/\bredirect\s*:\s*["']manual["']/.test(callText)) {
      errors.push(
        `${label}:${lineNum}: outbound fetch() must set redirect: "manual"`,
      );
    }
  }

  return errors;
}

export function lintRelay(relayDir) {
  const errors = [];
  const jsFiles = [];
  const textFiles = [];

  for (const name of ["package.json", "wrangler.toml.example"]) {
    const full = path.join(relayDir, name);
    if (fs.existsSync(full)) textFiles.push(full);
  }

  for (const dir of RELAY_DIRS) {
    const fullDir = path.join(relayDir, dir);
    if (!fs.existsSync(fullDir)) continue;
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name);
      const full = path.join(fullDir, entry.name);
      if (TEXT_EXTENSIONS.has(ext)) textFiles.push(full);
      if (JS_EXTENSIONS.has(ext)) jsFiles.push(full);
    }
  }

  for (const filePath of textFiles.sort()) {
    const rel = path.relative(relayDir, filePath);
    errors.push(...checkEncodingAndEol(rel, fs.readFileSync(filePath)));
  }

  for (const filePath of jsFiles.sort()) {
    const err = checkJsSyntax(filePath);
    if (err) errors.push(err);
  }

  const workerPath = path.join(relayDir, "src", "worker.js");
  if (fs.existsSync(workerPath)) {
    const src = fs.readFileSync(workerPath, "utf-8");
    errors.push(...lintWorkerSource(src, "src/worker.js"));
  }

  return { errors, checkedJsFiles: jsFiles.length };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const relayDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { errors, checkedJsFiles } = lintRelay(relayDir);
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exit(1);
  }
  console.log(`relay lint ok (${checkedJsFiles} JS/MJS files checked)`);
}
