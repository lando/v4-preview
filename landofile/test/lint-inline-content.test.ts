import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lint-inline-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const lint = async (document: Record<string, unknown>) => {
  await writeFile(join(root, ".lando.yml"), Bun.YAML.stringify({ name: "inline", ...document }, null, 2));
  const { violations } = await Effect.runPromise(
    lintLandofile(
      { cwd: root },
      {
        ports: makeTestLandofilePorts(root),
        stateStore: makeTestLandofileStateStore(),
        templates: { modules: [] },
      },
    ).pipe(Effect.provide(approvedTypeScriptFixture(root))),
  );
  return violations;
};

const lintMount = (mount: Record<string, unknown>) =>
  lint({ services: { web: { type: "compose", image: "alpine", mounts: [{ target: "/etc/a", ...mount }] } } });

const at = (key: string) => ["services", "web", "mounts", 0, key];

test.each([
  { key: "source", value: "./x", advice: "type: bind" },
  { key: "readOnly", value: false, advice: "always read-only" },
  { key: "createHostPath", value: true, advice: "Remove createHostPath" },
  { key: "excludes", value: ["x"], advice: "Remove excludes" },
  { key: "includes", value: ["x"], advice: "Remove includes" },
])("an inline mount refuses only $key", async ({ key, value, advice }) => {
  expect(await lintMount({ type: "inline", content: "x", [key]: value })).toEqual([
    expect.objectContaining({
      path: at(key),
      severity: "error",
      suggestion: expect.stringContaining(advice),
    }),
  ]);
});

test.each([
  { mount: { content: "x" }, key: "content" },
  { mount: { source: "./x", content: "x" }, key: "content" },
  { mount: { type: "volume", source: "x", content: "x" }, key: "content" },
  { mount: { type: "bind", source: "./x", mode: "0444" }, key: "mode" },
])("$mount is told that $key belongs to an inline mount", async ({ mount, key }) => {
  expect(await lintMount(mount)).toEqual([
    expect.objectContaining({ path: at(key), suggestion: expect.stringContaining("type: inline") }),
  ]);
});

test("a decimal-looking inline mode warns with the octal spelling", async () => {
  expect(await lintMount({ type: "inline", content: "x", mode: 444 })).toEqual([
    expect.objectContaining({
      path: at("mode"),
      severity: "warning",
      suggestion: expect.stringContaining('"0444"'),
    }),
  ]);
});

test.each([
  ["secrets", { secrets: [{ source: "token", mode: 400 }] }, ["secrets", 0, "mode"]],
  [
    "build.secrets",
    { build: { artifact: "true", secrets: [{ source: "token", mode: 400 }] } },
    ["build", "secrets", 0, "mode"],
  ],
])("a decimal-looking mode in %s warns with the octal spelling", async (_label, service, path) => {
  const violations = await lint({
    secrets: { token: { environment: "TOKEN" } },
    services: { web: { type: "compose", image: "alpine", ...service } },
  });
  expect(violations).toEqual([
    expect.objectContaining({
      path: ["services", "web", ...path],
      severity: "warning",
      suggestion: expect.stringContaining('"0400"'),
    }),
  ]);
});

test("a config read from a host variable is refused with the expression to write instead", async () => {
  expect(await lint({ configs: { demo: { environment: "TOKEN" } } })).toEqual([
    expect.objectContaining({
      path: ["configs", "demo", "environment"],
      severity: "error",
      suggestion: expect.stringContaining('content: "{{ env.NAME }}"'),
    }),
  ]);
});
