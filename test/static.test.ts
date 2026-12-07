import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifest } from "../manifest.ts";
import { buildStatic } from "../scripts/build-static.ts";

const root = new URL("..", import.meta.url).pathname;
const files = (dir: string, base = dir): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)])).sort();

describe("build:static", () => {
  const out = mkdtempSync(join(tmpdir(), "confluence-static-"));
  buildStatic(root, out);

  test("static/ holds the spec the manifest names and the migrations, and nothing else", () => {
    expect(manifest.surfaces.runtime_api?.spec).toBe("./openapi.yaml");
    expect(manifest.schema?.migrations).toBe("./migrations/");
    expect(manifest.surfaces.console).toBeNull();
    expect((manifest as { static_files?: string }).static_files).toBeUndefined();
    const expected = ["openapi.yaml", ...files(join(root, "migrations")).map((f) => `migrations/${f}`)].sort();
    expect(files(out)).toEqual(expected);
    expect(expected.filter((f) => f.endsWith(".up.sql")).length).toBe(1);
  });

  test("every file is a byte copy of the repository's file", () => {
    for (const f of files(out)) expect([f, readFileSync(join(out, f)).equals(readFileSync(join(root, f)))]).toEqual([f, true]);
  });

  test("static/ is git-ignored and the package has the script", () => {
    expect(readFileSync(join(root, ".gitignore"), "utf8").split("\n")).toContain("static/");
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["build:static"]).toBe("bun scripts/build-static.ts");
  });

  test("a rebuild replaces the directory", () => {
    buildStatic(root, out);
    expect(statSync(join(out, "openapi.yaml")).isFile()).toBe(true);
    rmSync(out, { recursive: true, force: true });
  });
});
