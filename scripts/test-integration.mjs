#!/usr/bin/env node
// Cross-component integration: real extension modules (compiled) -> real
// outbox -> real HTTP -> real Python archive service -> SQLite/raw/blobs ->
// render/verify. No browser is required; the content engine runs against a
// fake DOM, but every hop after that is the production code path.
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { repoRoot } from "./tsc.mjs";

const build = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build.mjs")], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const result = spawnSync(
  process.execPath,
  ["--experimental-test-isolation=none", "--test", "tests/integration/**/*.test.mjs"],
  { cwd: repoRoot, stdio: "inherit", env: { ...process.env, CCA_INTEGRATION: "1" } },
);
process.exit(result.status ?? 1);
