import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-service-field-ownership-"));
  await writeFile(join(root, "Dockerfile"), "FROM alpine:3\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const lint = async (service: string) => {
  await writeFile(join(root, ".lando.yml"), `name: field-ownership\nservices:\n  web:\n${service}`);
  const result = await Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.provide(
        Layer.merge(
          Plugins.layerWith({ app: false, user: false }, bundledPluginModules()),
          BunFileSystem.layer,
        ),
      ),
    ),
  );
  return result.violations.map(({ path, rule, message, suggestion }) => ({
    path,
    rule,
    message,
    suggestion,
  }));
};

describe("service field ownership (allowOverride and framework)", () => {
  test.each([
    "    type: apache\n    allowOverride: true\n",
    "    type: apache\n    allowOverride: false\n",
    "    type: php:8.4\n    allowOverride: true\n",
    "    type: php:8.4\n    framework: wordpress\n",
    "    type: php:8.4\n    framework: none\n",
    "    type: php:8.4\n    image: custom/php:8.4\n    framework: wordpress\n",
    "    type: python:3.12\n    framework: fastapi\n",
    "    type: ruby:3.3\n    framework: sinatra\n",
  ])("accepts owned allowOverride and framework declarations:\n%s", async (service) => {
    expect(await lint(service)).toEqual([]);
  });

  test.each([
    { label: "nginx", service: "    type: nginx\n    allowOverride: true\n" },
    { label: "node", service: "    type: node:22\n    allowOverride: true\n" },
    {
      label: "apache with authored command",
      service: "    type: apache\n    command: httpd-foreground\n    allowOverride: true\n",
    },
    {
      label: "apache with custom image",
      service: "    type: apache\n    image: httpd:2.4\n    allowOverride: true\n",
    },
    {
      label: "apache with replacement build.context",
      service: "    type: apache\n    build:\n      context: .\n    allowOverride: true\n",
    },
    {
      label: "php with custom image",
      service: "    type: php:8.4\n    image: custom/php:8.4\n    allowOverride: true\n",
    },
  ])("rejects allowOverride on $label", async ({ service }) => {
    const violations = await lint(service);
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", "allowOverride"],
        rule: "landofile.service",
        message:
          "Service web sets allowOverride, but Lando cannot configure Apache overrides on this service.",
      }),
    ]);
  });

  test.each([
    { label: "node", service: "    type: node:22\n    framework: express\n" },
    { label: "nginx", service: "    type: nginx\n    framework: none\n" },
    { label: "apache", service: "    type: apache\n    framework: none\n" },
    { label: "postgres", service: "    type: postgres:16\n    framework: none\n" },
  ])("rejects framework on $label", async ({ service }) => {
    const violations = await lint(service);
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", "framework"],
        rule: "landofile.service",
        message: "Service web sets framework, but its type has no framework presets.",
      }),
    ]);
  });

  test.each(["echo", "none"])("rejects Go framework %s with Go-specific remediation", async (framework) => {
    const violations = await lint(`    type: go:1.27\n    framework: ${framework}\n`);
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", "framework"],
        rule: "landofile.service",
        message: `Go has no framework presets (got "${framework}").`,
      }),
    ]);
  });

  test("rejects unsupported PHP framework typos with PHP-specific remediation", async () => {
    const violations = await lint("    type: php:8.4\n    framework: wordpres\n");
    expect(violations).toEqual([
      expect.objectContaining({
        path: ["services", "web", "framework"],
        rule: "landofile.service",
        message: 'Unsupported PHP framework "wordpres".',
      }),
    ]);
  });
});
