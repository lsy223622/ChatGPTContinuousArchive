#!/usr/bin/env node
// Tiny wrapper so scripts never depend on a global tsc or a pnpm/.bin shim.
// The repository pins TypeScript 7.0.2 in devDependencies.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildJsDir, scratchEnv } from "./scratch.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function tscPath() {
  const candidates = [
    path.join(repoRoot, "node_modules", "typescript", "bin", "tsc"),
    path.join(repoRoot, "node_modules", "typescript", "bin", "tsc.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function runTsc(projectDir, extraArgs = []) {
  const bin = tscPath();
  if (!bin) {
    console.error(
      "[build] typescript is not installed.\n" +
        "        Run `npm ci` or `npm install` (see docs/usage.md).",
    );
    process.exit(2);
  }
  const result = spawnSync(process.execPath, [bin, "-p", projectDir, "--outDir", buildJsDir, ...extraArgs], {
    cwd: repoRoot,
    stdio: "inherit",
    env: scratchEnv(),
  });
  if (result.status !== 0) {
    console.error(`[build] tsc failed for ${path.relative(repoRoot, projectDir)} (exit ${result.status})`);
    process.exit(result.status ?? 1);
  }
  // Use the same icon inventory in the content script and the VM tests.
  const vendor = readFileSync(path.join(repoRoot, "services/archive/src/cca/web/vendor/lucide-icons.js"), "utf8");
  const names = Object.keys(JSON.parse(vendor.slice(vendor.indexOf("{"), vendor.lastIndexOf("}") + 1)));
  const adapter = path.join(buildJsDir, "adapters/chatgpt_dom.js");
  writeFileSync(adapter, `const ccaBundledIcons = new Set(${JSON.stringify(names)});\n` + readFileSync(adapter, "utf8"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const project = process.argv[2] ?? path.join(repoRoot, "packages", "extension");
  runTsc(project, process.argv.slice(3));
}
