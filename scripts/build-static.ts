/**
 * Builds the bundle root `static/` the platform reads: the OpenAPI spec the manifest's `runtime_api.spec` names and the
 * migrations directory `schema.migrations` names, at the root of the bundle. There is no Console iframe, so nothing else
 * goes in. Usage: `bun scripts/build-static.ts` (repo root), or `buildStatic(root, outDir)` from a test.
 */
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";

export function buildStatic(root: string = ".", outDir: string = join(root, "static")): string[] {
  rmSync(outDir, { recursive: true, force: true });
  cpSync(join(root, "openapi.yaml"), join(outDir, "openapi.yaml"));
  cpSync(join(root, "migrations"), join(outDir, "migrations"), { recursive: true });
  return ["openapi.yaml", "migrations"];
}

if (import.meta.main) {
  const built = buildStatic();
  console.log(`[confluence] built static/: ${built.join(", ")}`);
}
