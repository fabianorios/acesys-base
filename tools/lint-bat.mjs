#!/usr/bin/env node
/**
 * Lightweight CMD batch linter: finds unescaped ( ) inside multi-line IF/FOR blocks.
 * Exit 1 on findings. Usage: node tools/lint-bat.mjs [files...]
 */
import fs from "node:fs";
import path from "node:path";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("usage: node tools/lint-bat.mjs <file.bat>...");
  process.exit(2);
}

let failed = 0;

for (const file of files) {
  const abs = path.resolve(file);
  const raw = fs.readFileSync(abs);
  if (!raw.includes(Buffer.from("\r\n"))) {
    console.error(`FAIL ${file}: missing CRLF line endings`);
    failed++;
  }
  const text = raw.toString("utf8").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  let depth = 0;
  let blockStart = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let line = lines[i];
    const trimmed = line.trim();
    const low = trimmed.toLowerCase();

    if (!trimmed || low.startsWith("rem ") || low === "rem" || low.startsWith("::")) {
      continue;
    }

    // Strip quoted strings for paren counting / echo checks
    const noQuotes = line.replace(/"[^"]*"/g, '""');

    // Detect start of multi-line IF/ELSE/FOR blocks: line ends with (
    // Single-line if ... ( cmd ) is ok if balanced on same line.
    const opens = (noQuotes.match(/\(/g) || []).length;
    const closes = (noQuotes.match(/\)/g) || []).length;

    if (depth === 0) {
      // Enter block only when more opens than closes on a control line
      if (
        (low.startsWith("if ") || low.startsWith("else") || low.startsWith("for ")) &&
        opens > closes
      ) {
        depth += opens - closes;
        blockStart = lineNo;
        continue;
      }
      continue;
    }

    // Inside a block
    // echo/call with raw ( ) is dangerous unless escaped with ^
    if (low.startsWith("echo") || low.startsWith("call :")) {
      // Find ( or ) not preceded by ^
      for (let c = 0; c < line.length; c++) {
        const ch = line[c];
        if ((ch === "(" || ch === ")") && (c === 0 || line[c - 1] !== "^")) {
          // Ignore parentheses that are only the block delimiters on else (
          if (low === "else (" || /^else\s*\(\s*$/i.test(trimmed)) break;
          console.error(
            `FAIL ${file}:${lineNo}: unescaped '${ch}' inside block started at line ${blockStart}: ${trimmed.slice(0, 120)}`,
          );
          failed++;
          break;
        }
      }
    }

    depth += opens - closes;
    if (depth < 0) {
      console.error(`FAIL ${file}:${lineNo}: extra ')' — block depth ${depth}`);
      failed++;
      depth = 0;
    }
  }

  if (depth !== 0) {
    console.error(`FAIL ${file}: unclosed block depth=${depth} (started near line ${blockStart})`);
    failed++;
  } else if (!failed) {
    // per-file ok printed later
  }
  if (failed === 0) {
    // keep going for other files; mark file ok
  }
  console.log(`checked ${file}`);
}

if (failed) {
  console.error(`lint-bat: ${failed} issue(s)`);
  process.exit(1);
}
console.log("lint-bat: ok");
