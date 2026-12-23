import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lint-router-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const write = (file: string, body: string) => writeFile(join(root, file), body);
const lint = () =>
  Effect.runPromise(
    lintLandofileSnapshot(
      { cwd: root },
      {
        ports: makeTestLandofilePorts(root),
        stateStore: makeTestLandofileStateStore(),
        templates: { modules: [] },
      },
    ),
  );

test("warns that a Landofile router.bindAddress is global-only", async () => {
  // Given a Landofile that sets the shared-router bind.
  await write(".lando.yml", "name: warning\nrouter:\n  bindAddress: 0.0.0.0\n");
  // When
  const { result, resolved } = await lint();
  // Then lint stays valid and names the global-only rule.
  expect(result.valid).toBe(true);
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "router.bind-address-global-only",
      severity: "warning",
      scopes: ["effective"],
      path: ["router", "bindAddress"],
      source: {
        file: join(root, ".lando.yml"),
        layer: "canonical",
        path: ["router", "bindAddress"],
      },
      line: 3,
      column: 3,
      suggestion: expect.stringContaining("lando start"),
    }),
  ]);
  expect(resolved?.document.router?.bindAddress).toBe("0.0.0.0");
});

test("does not warn when the Landofile omits router.bindAddress", async () => {
  // Given a Landofile that only pins router ports.
  await write(".lando.yml", "name: warning\nrouter:\n  httpPort: 8080\n");
  // When
  const { result } = await lint();
  // Then no bind-address warning is emitted.
  expect(result.valid).toBe(true);
  expect(result.violations.filter((issue) => issue.rule === "router.bind-address-global-only")).toEqual([]);
});

test.each([
  {
    label: "equal ports 8080/8080",
    yaml: "name: bad-ports\nrouter:\n  httpPort: 8080\n  httpsPort: 8080\n",
    path: ["router", "httpsPort"],
    line: 4,
  },
  {
    label: "httpPort 443",
    yaml: "name: bad-ports\nrouter:\n  httpPort: 443\n",
    path: ["router", "httpPort"],
    line: 3,
  },
  {
    label: "httpsPort 80",
    yaml: "name: bad-ports\nrouter:\n  httpsPort: 80\n",
    path: ["router", "httpsPort"],
    line: 3,
  },
])("refuses invalid Landofile router pair ($label) with line attribution", async ({ yaml, path, line }) => {
  await write(".lando.yml", yaml);
  const { result } = await lint();
  expect(result.valid).toBe(false);
  expect(result.violations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path,
        line,
        source: { file: join(root, ".lando.yml"), layer: "canonical", path },
        message: expect.stringContaining("router.httpPort"),
      }),
    ]),
  );
  const matching = result.violations.find((issue) => issue.path.join(".") === path.join("."));
  expect(matching?.message).toContain("router.httpsPort");
});
