import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const scratchRoot = path.resolve(process.env.CCA_TEMP_ROOT
  || path.join(os.tmpdir(), "cca"));
export const extensionDistDir = path.resolve(process.env.CCA_EXTENSION_DIST
  || fileURLToPath(new URL("../packages/extension/dist", import.meta.url)));
export const buildJsDir = path.join(scratchRoot, "extension-build", "js");

export function scratchEnv() {
  mkdirSync(scratchRoot, { recursive: true });
  return {
    ...process.env,
    TEMP: scratchRoot,
    TMP: scratchRoot,
    TMPDIR: scratchRoot,
    PYTHONDONTWRITEBYTECODE: "1",
  };
}
