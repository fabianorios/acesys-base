#!/usr/bin/env node
/**
 * Print the running git commit for acesys-base (playground / CLI).
 * Usage: npm run version
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(args) {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const line = git(["log", "-1", "--format=%h %ad %s", "--date=short"]);
const head = git(["rev-parse", "HEAD"]);
const main = git(["rev-parse", "origin/main"]);
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);

if (!line) {
  console.log("acesys-base: git version unavailable (not a clone?)");
  process.exit(1);
}

console.log(`acesys-base ${line}`);
console.log(`branch: ${branch || "?"}`);
if (head && main) {
  console.log(head === main ? "status: HEAD == origin/main" : "status: HEAD != origin/main");
  if (head !== main) {
    console.log(`  HEAD:        ${head}`);
    console.log(`  origin/main: ${main}`);
  }
} else if (head) {
  console.log(`HEAD: ${head}`);
  console.log("status: origin/main not fetched yet (run: git fetch origin)");
}
