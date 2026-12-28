import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitLandofileYaml, override } from "@lando/sdk/landofile";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import {
  loadTestLandofileLayers as loadLandofileLayers,
  makeTestLandofilePorts,
  makeTestLandofileStateStore,
} from "./support.ts";

test("environment list expressions keep their source when merged with an inherited map", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-assignment-merge-"));
  try {
    await Bun.write(
      join(root, ".lando.base.yml"),
      "services:\n  web:\n    environment:\n      LOWER: lower\n",
    );
    await Bun.write(
      join(root, ".lando.yml"),
      'services:\n  web:\n    environment:\n      - "UPPER={{ app.name }}"\n',
    );
    const loaded = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
      }),
    );
    expect(loaded.services?.[ServiceName.make("web")]?.environment).toEqual({
      LOWER: "lower",
      UPPER: "{{ app.name }}",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  {
    base: "extraArgs: [--maxmemory, 10mb]",
    local: "extraArgs: [--maxclients, '100']",
    expected: { extraArgs: ["--maxclients", "100"] },
  },
  { base: "extraArgs: [--maxmemory, 10mb]", local: "extraArgs: []", expected: { extraArgs: [] } },
  {
    base: "healthcheck:\n      test: curl -f x",
    local: "healthcheck: false",
    expected: { healthcheck: false },
  },
  {
    base: "healthcheck: false",
    local: "healthcheck: curl -f x",
    expected: { healthcheck: { kind: "command", command: "curl -f x" } },
  },
  {
    dist: "healthcheck:\n      command: old",
    base: "healthcheck: false",
    local: "healthcheck:\n      kind: command",
    expected: { healthcheck: { kind: "command" } },
  },
  {
    base: "healthcheck: false",
    local: "healthcheck:\n      interval: 5s",
    expected: { healthcheck: { intervalSeconds: 5 } },
  },
  {
    base: "appMount:\n      target: /app\n      excludes:\n        - vendor",
    local: "appMount: /site",
    expected: { appMount: { target: "/site" } },
  },
  {
    base: "appMount:\n      target: /app\n      excludes:\n        - vendor",
    local: "appMount: false",
    expected: { appMount: false },
  },
])("the layered loader canonicalizes shorthand overrides: $local", async (fixture) => {
  const { base, local, expected } = fixture;
  const root = await mkdtemp(join(tmpdir(), "lando-shorthand-layers-"));
  const canonical = join(root, ".lando.yml");
  try {
    if ("dist" in fixture)
      await Bun.write(join(root, ".lando.dist.yml"), `services:\n  web:\n    ${fixture.dist}\n`);
    await Bun.write(canonical, `name: layered\nservices:\n  web:\n    ${base}\n`);
    await Bun.write(join(root, ".lando.local.yml"), `services:\n  web:\n    ${local}\n`);
    const result = await Effect.runPromise(
      loadLandofileLayers(root, canonical, {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        stateStore: makeTestLandofileStateStore(),
      }),
    );
    expect(result.services?.[ServiceName.make("web")]).toEqual(expected);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const boundary of ["root layers", "root layers with variants: []", "a selected variant"]) {
  test.each([
    { label: "empty list clears", env: [], expected: {} },
    { label: "empty map inherits", env: {}, expected: { A: "one" } },
    { label: "override replaces", env: override(["B=two"]), expected: { B: "two" } },
  ])(`tooling env across ${boundary}: $label`, async ({ env, expected }) => {
    const root = await mkdtemp(join(tmpdir(), "lando-tooling-env-"));
    const canonical = join(root, ".lando.yml");
    const toolingEnv = (value: unknown) => ({
      toolingDefaults: { env: value },
      tooling: { check: { cmd: "echo ok", env: value, vars: { captured: { sh: "echo data", env: value } } } },
    });
    try {
      const local = toolingEnv(env);
      await Bun.write(
        canonical,
        emitLandofileYaml({
          name: "layered",
          ...toolingEnv(["A=one"]),
          ...(boundary === "a selected variant"
            ? { variants: [{ config: local }] }
            : boundary === "root layers with variants: []"
              ? { variants: [] }
              : {}),
        }),
      );
      if (boundary !== "a selected variant")
        await Bun.write(join(root, ".lando.local.yml"), emitLandofileYaml(local));
      const { tooling, toolingDefaults } = await Effect.runPromise(
        loadLandofileLayers(root, canonical, {
          ports: makeTestLandofilePorts(root),
          templates: { modules: [] },
        }),
      );
      expect(toolingDefaults?.env).toEqual(expected);
      const task = tooling?.check;
      const structured = typeof task === "object" ? task : undefined;
      expect(structured?.env).toEqual(expected);
      const captured = structured?.vars?.captured;
      expect(typeof captured === "object" ? captured?.env : undefined).toEqual(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("the layered loader retains the authored recipe route before template materialization", async () => {
  // Given the built-in recipe's literal both route and an unrelated local route.
  const root = await mkdtemp(join(tmpdir(), "lando-templated-route-layers-"));
  const canonical = join(root, ".lando.yml");
  try {
    await Bun.write(
      canonical,
      'name: layered\nservices:\n  web:\n    type: nginx\n    routes:\n      - hostname: "{{ app.name }}.{{ router.defaultDomain }}"\n        scheme: both\n',
    );
    await Bun.write(
      join(root, ".lando.local.yml"),
      "services:\n  web:\n    routes:\n      - hostname: extra.test\n",
    );
    // When the real loader merges the layers before planning materializes expressions.
    const result = await Effect.runPromise(
      loadLandofileLayers(root, canonical, {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        stateStore: makeTestLandofileStateStore(),
      }),
    );
    // Then the recipe route stays authored and the extra route appends.
    expect(result.services?.[ServiceName.make("web")]?.routes).toEqual([
      { hostname: "{{ app.name }}.{{ router.defaultDomain }}", scheme: "both" },
      { hostname: "extra.test" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the layered loader preserves shorthand routes and replaces event steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-merge-rules-"));
  const canonical = join(root, ".lando.yml");
  try {
    await Bun.write(
      canonical,
      "name: layered\nservices:\n  web:\n    type: nginx\n    routes:\n      - web.a.test\n      - web.b.test\nevents:\n  post-start:\n    - service: web\n      cmd: old\n    - service: web\n      cmd: seed\n",
    );
    await Bun.write(
      join(root, ".lando.local.yml"),
      "services:\n  web:\n    routes:\n      - hostname: web.a.test\n        pathPrefix: /api\nevents:\n  post-start:\n    - service: web\n      cmd: echo local\n",
    );
    const result = await Effect.runPromise(
      loadLandofileLayers(root, canonical, {
        ports: makeTestLandofilePorts(root),
        templates: { modules: [] },
        stateStore: makeTestLandofileStateStore(),
      }),
    );
    expect(result.services?.[ServiceName.make("web")]?.routes).toEqual([
      "web.a.test",
      "web.b.test",
      { hostname: "web.a.test", pathPrefix: "/api" },
    ]);
    expect(result.events?.["post-start"]).toEqual([{ service: "web", cmd: "echo local" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
