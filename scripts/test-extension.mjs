#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { repoRoot } from "./tsc.mjs";

// The Windows dev sandbox blocks the anonymous pipes Node's test runner uses to
// spawn per-file workers (`spawn EPERM`). Running all test files in one process
// is deterministic here; each test still creates its own VM/fixtures, so state
// isolation is explicit rather than process-level.
export function runNodeTests(testGlob) {
  const args = ["--experimental-test-isolation=none", "--test", testGlob];
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("test-extension.mjs")) {
  const build = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build.mjs")], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
  runNodeTests("packages/extension/tests/**/*.test.mjs");
}
