#!/usr/bin/env node
// One command for the M1 verification suite that does not need a browser:
//   build extension -> extension unit tests -> archive service tests ->
//   harness tests -> cross-component integration tests.
//
// Browser E2E lives in `npm run test:e2e` and is documented separately.
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { repoRoot } from "./tsc.mjs";
import { scratchEnv } from "./scratch.mjs";

const steps = [];
function step(name, command, args, options = {}) {
  steps.push({ name, command, args, options });
}

step("build extension", process.execPath, [path.join(repoRoot, "scripts", "build.mjs")]);
step("extension unit tests", process.execPath, [
  "--experimental-test-isolation=none",
  "--test",
  "packages/extension/tests/**/*.test.mjs",
]);
step("archive service tests", "python", [path.join(repoRoot, "services", "archive", "run_tests.py")]);
step("harness tests", "python", [path.join(repoRoot, "tests", "harness", "run_tests.py")]);
step("integration tests", process.execPath, [
  "--experimental-test-isolation=none",
  "--test",
  "tests/integration/**/*.test.mjs",
]);

const summary = [];
for (const { name, command, args, options } of steps) {
  console.log(`\n=== ${name} ===`);
  const started = Date.now();
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: "inherit", env: scratchEnv(), ...options });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  summary.push({ name, status: result.status, seconds });
  if (result.status !== 0) {
    console.error(`\n[test] FAILED: ${name} (exit ${result.status}) after ${seconds}s`);
    printSummary(summary);
    process.exit(result.status ?? 1);
  }
  console.log(`[test] ok: ${name} (${seconds}s)`);
}

function printSummary(rows) {
  console.log("\n=== summary ===");
  for (const row of rows) console.log(`${row.status === 0 ? "PASS" : "FAIL"}  ${row.name}  ${row.seconds}s`);
}

printSummary(summary);
