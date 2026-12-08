#!/usr/bin/env node
// Optional browser end-to-end suite. Requires playwright + a Chromium/Edge
// build that permits --load-extension in the current environment.
// If Playwright is unavailable we must fail loudly instead of pretending the
// browser layer was verified.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { repoRoot } from "./tsc.mjs";

const playwrightEntry = path.join(repoRoot, "node_modules", "playwright", "package.json");
if (!existsSync(playwrightEntry)) {
  console.error(
    "[e2e] SKIPPED: playwright is not installed in node_modules.\n" +
      "      Install it with `npm ci` or `npm install` (see docs/usage.md).\n" +
      "      This run must be reported as `untested`, not as a pass.",
  );
  process.exit(3);
}

const build = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build.mjs")], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const result = spawnSync(
  process.execPath,
  ["--experimental-test-isolation=none", "--test", "tests/e2e/**/*.test.mjs"],
  {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, CCA_E2E: "1" },
  },
);
process.exit(result.status ?? 1);
