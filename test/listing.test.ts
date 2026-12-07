import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { ATLASSIAN_API, CONFLUENCE_ROLE } from "../src/outbound.ts";
import { INSTALL_CONFIG, KEY_CAPTURE_BODIES, KEY_CLOUD_ID, resolveSettings } from "../src/settings.ts";
import { SCHEMA_TABLES } from "./fake-tables.ts";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const pkg = JSON.parse(read("package.json"));
const openapi = read("openapi.yaml");
const listing = manifest.listing;

// Claims the extension does not back: the platform or other extensions do these.
const NOT_CLAIMED = ["maker-checker", "semantic search", "compliance audit agent", "auto-linkage", "bidirectional"];
const BANNED = ["product", "honest", "not served", "this release", "later release", "coming soon", "w" + "2", "w" + "6", "w" + "7", "\xA7", "sm" + "/pm", "broad" + "cast"];

const freeText: Record<string, string> = {
  "manifest.description": manifest.description,
  "listing.tagline": listing.tagline,
  "listing.summary": listing.summary,
  "listing.description": listing.description,
  "listing.keywords": listing.keywords.join(" "),
  "package.description": pkg.description,
  "openapi.yaml": openapi,
  "endpoint descriptions": (manifest.external_endpoints ?? []).map((e) => e.description).join("\n"),
  "install_config": INSTALL_CONFIG.map((c) => `${c.label} ${c.description}`).join("\n"),
  "docs/README.md": read("docs/README.md"),
  "docs/usage-guide.md": read("docs/usage-guide.md"),
  "docs/api-reference.md": read("docs/api-reference.md"),
};

describe("listing", () => {
  test("tagline is at most 50 characters", () => {
    expect(listing.tagline.length).toBeLessThanOrEqual(50);
    expect(listing.tagline.length).toBeGreaterThan(0);
  });
  test("documentation_url is the docs folder of the repository named by the slug", () => {
    expect(listing.documentation_url).toBe(`https://github.com/k9o-community/k9o-${manifest.slug}/docs/`);
  });
  test("package and manifest versions agree with the spec file", () => {
    expect(manifest.version).toBe("1.0.2");
    expect(pkg.version).toBe(manifest.version);
    expect(openapi).toContain(`version: "${manifest.version}"`);
  });
  for (const [where, text] of Object.entries(freeText)) {
    test(`${where}: no unbacked claim and no banned word`, () => {
      const lower = text.toLowerCase();
      // The guides may name what the extension does not do (Maker-Checker, semantic search); the listing and spec may not claim it.
      for (const w of where.startsWith("docs/") ? BANNED : [...NOT_CLAIMED, ...BANNED]) {
        const re = new RegExp(`(?<![\\w-])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
        expect([w, re.test(lower)]).toEqual([w, false]);
      }
    });
  }
  test("public copy has no 'yet' as a word", () => {
    for (const t of [listing.description, listing.summary, read("docs/README.md"), read("docs/api-reference.md"), read("docs/usage-guide.md")]) expect(/\byet\b/i.test(t)).toBe(false);
  });
});

describe("openapi", () => {
  test("servers default is the placeholder, never a real host", () => {
    expect(openapi).toContain('url: "https://{orgSlug}.{apiHost}/@{projectSlug}/extensions/confluence/v1"');
    expect(openapi).toContain('default: "api-host"');
  });
  test("every route the manifest declares is in the spec", () => {
    for (const e of manifest.external_endpoints ?? []) {
      const path = e.path.replace(/:(\w+)/g, "{$1}");
      expect([path, openapi.includes(`\n  ${path}:`)]).toEqual([path, true]);
    }
    expect(openapi).toContain("\n  /confluence:");
  });
});

describe("manifest", () => {
  test("the migrations, the manifest tables and the personal-data entries are the same seven tables", () => {
    const tables = [...(manifest.schema?.tables ?? [])].sort();
    expect(tables).toEqual([...SCHEMA_TABLES].sort());
    expect(tables.length).toBe(7);
    expect((manifest.personal_data ?? []).map((p) => p.table).sort()).toEqual(tables);
  });
  test("no stored column is an Atlassian account id", () => {
    const sql = read("migrations/20261124000001_init.up.sql").replace(/--.*$/gm, "");
    expect(/account_id|accountid/i.test(sql)).toBe(false);
  });
  test("every personal-data subject column exists in its table", () => {
    const sql = read("migrations/20261124000001_init.up.sql");
    for (const p of manifest.personal_data ?? []) {
      if (p.subject_column === undefined) continue;
      const block = new RegExp(`CREATE TABLE ${p.table} \\(([\\s\\S]*?)\\n\\);`).exec(sql)?.[1] ?? "";
      expect([p.table, new RegExp(`^\\s*${p.subject_column}\\s`, "m").test(block)]).toEqual([p.table, true]);
    }
  });
  test("webhook ingress: atlassian-jwt on /confluence, Authorization header, no secret value", () => {
    expect(manifest.webhook_ingress).toEqual([
      { path: "/confluence", signature_scheme: "atlassian-jwt", signature_header: "Authorization", signing_secret_ref: "kibo://webhook-secrets/confluence", enabled: true },
    ]);
    expect(read("function/main.ts")).toContain('webhookIngress.handle("/confluence"');
  });
  test("one credential role, generic oauth shape, atlassian issuer, one destination host, granted by egress authenticated_send", () => {
    expect(manifest.requires).toHaveLength(1);
    const r = manifest.requires?.[0];
    expect(r?.role).toBe(CONFLUENCE_ROLE);
    expect(r?.shape).toBe("oauth2_authorization_code");
    expect(r?.issuer).toBe("atlassian");
    expect(r?.destination_hosts).toEqual([new URL(ATLASSIAN_API).host]);
    expect(r?.credential_source).toBe("install");
    const egress = (manifest.permissions ?? []).filter((p) => p.domain === "egress");
    expect(egress).toEqual([{ domain: "egress", action: "authenticated_send", qualifier: [CONFLUENCE_ROLE] }]);
  });
  test("the vendor name is not in the credential shape or role scheme", () => {
    expect(JSON.stringify(manifest.requires?.map((r) => r.shape))).not.toMatch(/atlassian|confluence/i);
  });
  test("install_config is what settings.ts resolves", () => {
    expect((manifest.install_config ?? []).map((c) => c.key)).toEqual([KEY_CLOUD_ID, KEY_CAPTURE_BODIES]);
    for (const c of manifest.install_config ?? []) {
      const resolved = resolveSettings({});
      expect(c.default).toBe(c.key === KEY_CLOUD_ID ? resolved.cloudId : resolved.captureBodies);
    }
  });
  test("settings: a bad value is treated as unset", () => {
    expect(resolveSettings(undefined)).toEqual({ cloudId: "", captureBodies: false });
    expect(resolveSettings({ cloud_id: "../x", capture_page_bodies: "no" })).toEqual({ cloudId: "", captureBodies: false });
    expect(resolveSettings({ cloud_id: "11111111-2222-3333-4444-555555555555", capture_page_bodies: false })).toEqual({ cloudId: "11111111-2222-3333-4444-555555555555", captureBodies: false });
  });
  test("capture_page_bodies defaults to off in the manifest and in the code, and the docs say so", () => {
    const c = (manifest.install_config ?? []).find((x) => x.key === KEY_CAPTURE_BODIES);
    expect(c?.default).toBe(false);
    expect(resolveSettings({}).captureBodies).toBe(false);
    expect(read("docs/README.md")).toMatch(/capture_page_bodies` \| on\/off \| off/);
    expect(read("docs/api-reference.md")).toMatch(/capture_page_bodies` \| on\/off \| off/);
  });
  test("the credential scopes are exactly the eight in use: no comment scope, nothing added", () => {
    expect(manifest.requires?.[0]?.oauth?.scopes).toEqual([
      "offline_access", "read:page:confluence", "write:page:confluence", "delete:page:confluence",
      "read:space:confluence", "write:space:confluence", "read:user:confluence", "search:confluence",
    ]);
  });
  test("the listing carries the two access lines", () => {
    expect(listing.description).toContain("Editors and admins act with the connected account's access.");
    expect(listing.description).toContain("With bodies on, every page the connected account can read, restricted spaces included, is copied into project tables.");
  });
});

describe("no secret and no stray host in code", () => {
  const files = (dir: string): string[] =>
    readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  const code = [...files("src"), ...files("function")];

  test("no source file builds an Authorization header or reads a client secret or token", () => {
    for (const f of code) {
      const text = read(f);
      expect([f, /authorization\s*:/i.test(text.replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, ""))]).toEqual([f, false]);
      expect([f, /client_secret|clientSecret|refresh_token|access_token/.test(text)]).toEqual([f, false]);
    }
  });

  test("every https host in code, spec and docs is a documented vendor host, the publisher, the docs repository or a placeholder", () => {
    const allowed = new Set(["api.atlassian.com", "kilimanjaro.dev", "github.com", "developer.atlassian.com", "{orgSlug}.{apiHost}", "127.0.0.1"]);
    const all = [...code, "manifest.ts", "openapi.yaml", ...files("docs")];
    for (const f of all) {
      for (const m of read(f).matchAll(/https?:\/\/([A-Za-z0-9.{}<>_-]+)/g)) {
        const host = m[1] ?? "";
        if (host.startsWith("<") || host.startsWith("{") && host !== "{orgSlug}.{apiHost}") continue;
        if (!allowed.has(host)) throw new Error(`${f}: unexpected host ${host}`);
      }
    }
  });
});

describe("docs", () => {
  test("the three guides and the snippets folder exist, and every snippet is referenced", () => {
    for (const f of ["docs/README.md", "docs/usage-guide.md", "docs/api-reference.md"]) expect(existsSync(new URL(`../${f}`, import.meta.url))).toBe(true);
    const guides = read("docs/README.md") + read("docs/usage-guide.md");
    for (const s of readdirSync(new URL("../docs/snippets/illustrative", import.meta.url))) expect([s, guides.includes(s)]).toEqual([s, true]);
  });
  test("the API reference names every table, route path and error code", () => {
    const ref = read("docs/api-reference.md");
    for (const t of manifest.schema?.tables ?? []) expect([t, ref.includes(`\`${t}\``)]).toEqual([t, true]);
    for (const e of manifest.external_endpoints ?? []) expect([e.path, ref.includes(e.path)]).toEqual([e.path, true]);
    const codes = [...read("src/errors.ts").matchAll(/^\s+(CONFLUENCE_[A-Z_]+):/gm)].map((m) => m[1] ?? "");
    expect(codes.length).toBeGreaterThanOrEqual(10);
    for (const c of codes) expect([c, ref.includes(`\`${c}\``)]).toEqual([c, true]);
  });
  test("documented limits match the code", () => {
    expect(read("docs/README.md")).toContain("1,000,000 characters");
    expect(read("src/ingest.ts")).toContain("1_000_000");
  });
});

describe("listing size", () => {
  test("the description fits the validator's 2048 characters", () => {
    expect(listing.description.length).toBeLessThanOrEqual(2048);
  });
});
