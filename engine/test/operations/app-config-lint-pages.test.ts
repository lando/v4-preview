import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

const lint = async (pages: string) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-pages-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      `name: shop\nservices:\n  web:\n    type: nginx\n  mailpit:\n    type: mailpit\npages:\n${pages}`,
    );
    return await Effect.runPromise(
      appConfigLint({ cwd: root }).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("accepts pages of the app's own services", async () => {
  const { valid, violations } = await lint("  admin: admin/\n  mail: { service: mailpit }\n");
  expect(violations.filter(({ path }) => path[0] === "pages")).toEqual([]);
  expect(valid).toBe(true);
});

test("warns about a page on a service the app does not have and suggests the closest", async () => {
  const { valid, violations } = await lint("  mail: { service: mailpti, path: inbox }\n");
  const findings = violations.filter(({ path }) => path[0] === "pages");
  expect(findings).toMatchObject([
    {
      rule: "landofile.page",
      reason: "unknown-service",
      severity: "warning",
      path: ["pages", "mail", "service"],
    },
  ]);
  expect(findings[0]?.message).toContain("pages.mail.service names service mailpti");
  expect(findings[0]?.suggestion).toContain('Did you mean "mailpit"?');
  // The app itself is fine, so a start is not blocked.
  expect(valid).toBe(true);
});

test.each(["  admin: https://shop.lndo.site/admin\n", "  admin: { service: web, path: 'http://x/admin' }\n"])(
  "explains a full URL: %s",
  async (pages) => {
    const { valid, violations } = await lint(pages);
    expect(valid).toBe(false);
    expect(
      violations.map(({ message, suggestion }) => `${message} ${suggestion ?? ""}`).join("\n"),
    ).toContain("Use only the part after the hostname.");
  },
);

test("names the rule for a page name that holds a dot", async () => {
  const { valid, violations } = await lint("  docs.site: docs/\n");
  expect(valid).toBe(false);
  expect(JSON.stringify(violations)).toContain("page name of letters, digits, hyphens, or underscores");
});
