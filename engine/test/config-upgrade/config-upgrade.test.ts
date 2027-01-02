import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { ConfigUpgradeChange, ConfigUpgradeListing } from "@lando/sdk/schema";
import { AbsolutePath, PluginManifest } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Context, Effect, Schema } from "effect";
import { installEngineComposition } from "../../src/composition.ts";
import { appConfigUpgrade, noticeConfigUpgrades } from "../../src/operations/app-config-upgrade.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { layer as eventServiceLayer } from "../../src/services/event-service.ts";
import { approvedTypeScriptFixture } from "../_support/project-typescript-approval.ts";
import * as TestLandofileServiceLayer from "../services/landofile-layer.ts";

type Entry = Record<string, unknown> & { readonly id: string };
type UpgradeOptions = Parameters<typeof appConfigUpgrade>[0];

const upgrade = (id: string, changes: readonly unknown[], appliesTo?: unknown): Entry => ({
  id,
  reason: `Reason for ${id}.`,
  changes,
  ...(appliesTo === undefined ? {} : { appliesTo }),
});
const set = (path: string, value: ConfigUpgradeChange["value"]): ConfigUpgradeChange => ({
  op: "set",
  path,
  value,
});
const unset = (path: string, value: unknown) => ({ op: "unset", path, value });

let root = "";
let state: ReturnType<typeof makeTestStateStore>;
let warnings: ReturnType<typeof makeCommandWarnings>;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-upgrade-")));
  state = makeTestStateStore();
  warnings = makeCommandWarnings();
});
afterEach(() => rm(root, { recursive: true, force: true }));

const file = (name = ".lando.yml") => join(root, name);
const write = (text: string, name?: string) => Bun.write(file(name), text);
const read = (name?: string) => Bun.file(file(name)).text();

const provide = <A, E, R>(entries: readonly Entry[], effect: Effect.Effect<A, E, R>) => {
  const manifest = Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/upgrades",
    version: "1.0.0",
    api: 4,
    contributes: { configUpgrades: entries },
  });
  return effect.pipe(
    Effect.provide(TestLandofileServiceLayer.layer),
    Effect.provide(eventServiceLayer),
    Effect.provide(PrivateFileAccessService.layer),
    Effect.provide(state.layer),
    Effect.provideService(CommandWarnings, warnings),
    Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: file(".state") })),
    Effect.provideService(
      PluginContributionGraph,
      PluginContributionGraph.of({
        plugins: [{ source: "user", manifest }],
        globalPlugins: [],
        certificateAuthorities: [],
        commands: [],
        hostContext: Context.empty(),
      }),
    ),
  );
};

const run = (entries: readonly Entry[], options: UpgradeOptions = {}) =>
  Effect.runPromise(provide(entries, appConfigUpgrade({ cwd: root, ...options })));
const refused = (entries: readonly Entry[], options: UpgradeOptions) =>
  Effect.runPromise(provide(entries, Effect.flip(appConfigUpgrade({ cwd: root, ...options }))));

const list = async (entries: readonly Entry[]): Promise<readonly ConfigUpgradeListing[]> => {
  const result = await run(entries);
  if (!("upgrades" in result)) throw new TypeError("Expected a listing.");
  return result.upgrades;
};
const ids = async (entries: readonly Entry[]) => (await list(entries)).map(({ id }) => id);

const web = (body = "") => `name: upgrades\nservices:\n  web:\n    type: php:8.3\n${body}`;
const environment = (...lines: readonly string[]) =>
  `    environment:\n${lines.map((line) => `      ${line}\n`).join("")}`;

describe("what an app still needs", () => {
  test("an applied upgrade leaves the list without repeating its path in appliesTo", async () => {
    const entries = [upgrade("example.plain", [set("environment.A", "1"), unset("environment.OLD", "1")])];
    await write(web(environment('OLD: "1"')));
    expect(await run(entries, { id: "example.plain" })).toMatchObject({ changed: true });
    expect(await list(entries)).toEqual([]);
    const applied = await read();
    expect(Bun.YAML.parse(applied)).toMatchObject({ services: { web: { environment: { A: "1" } } } });
    expect(applied).not.toContain("OLD");
    expect(await run(entries, { id: "example.plain" })).toMatchObject({ changed: false, changes: [] });
  });

  test.each<[string, ConfigUpgradeChange["op"], string, string]>([
    ["a different scalar", "set", "environment.A", environment('A: "mine"')],
    ["an empty value", "set", "environment.A", environment('A: ""')],
    ["a scalar where a mapping would go", "set", "xdebug.mode", "    xdebug: false\n"],
    ["a different value to remove", "unset", "environment.A", environment('A: "mine"')],
    ["nothing to remove", "unset", "environment.A", ""],
  ])("leaves %s alone", async (_name, op, path, body) => {
    const entries = [upgrade("example.keep", [{ op, path, value: "1" }])];
    await write(web(body));
    expect(await ids(entries)).toEqual([]);
    expect(await run(entries, { id: "example.keep" })).toMatchObject({ changed: false });
    expect(await read()).toBe(web(body));
  });

  test("lists only the changes that are left", async () => {
    await write(web(environment('A: "1"')));
    expect(
      await list([upgrade("example.part", [set("environment.A", "1"), set("environment.B", "1")])]),
    ).toMatchObject([{ changes: [set("services.web.environment.B", "1")] }]);
  });

  test("lists upgrades by id, whatever order the plugin declares them in", async () => {
    await write(web());
    expect(
      await ids(
        ["example.c", "example.a", "example.b"].map((id) => upgrade(id, [set("environment.A", "1")])),
      ),
    ).toEqual(["example.a", "example.b", "example.c"]);
  });

  test.each([
    ["the app's recipe", { recipes: ["lamp"] }, ["cli", "node", "web"]],
    ["another recipe", { recipes: ["lemp"] }, []],
    ["service types", { serviceTypes: ["node"] }, ["node"]],
    ["versions", { serviceTypes: ["php"], versions: ["8.3"] }, ["web"]],
    ["an absent field", { serviceTypes: ["php"], fields: { "environment.MODE": { absent: true } } }, ["web"]],
    ["an equal field", { fields: { "environment.MODE": { equals: "dev" } } }, ["cli"]],
    ["stock images", { serviceTypes: ["node"], image: "stock" }, []],
    ["custom images", { image: "custom" }, ["node"]],
  ])("matches services by %s", async (_name, appliesTo, services) => {
    await write(`name: upgrades
recipe:
  id: lamp
  version: 1.0.0
  producer:
    sourceKind: bundled
    packageName: "@lando/recipe-lamp"
    recipeId: lamp
    manifestVersion: 1.0.0
    contentDigest: sha256:${"0".repeat(64)}
  options: {}
services:
  web:
    type: php:8.3
  cli:
    type: php:8.2
    environment:
      MODE: dev
  node:
    type: node:20
    image: example/node
`);
    const matched = (await list([upgrade("example.match", [set("environment.A", "1")], appliesTo)])).flatMap(
      ({ changes }) => changes.map(({ path }) => path.split(".")[1] ?? ""),
    );
    expect(matched).toEqual(services);
  });

  test("names conflicts exactly, and applying one settles what it covers", async () => {
    const entries = [
      upgrade("example.c1", [set("environment.C", "1")]),
      upgrade("example.c2", [set("environment.C", "2")]),
      upgrade("example.c3", [set("environment.C", "1"), set("environment.D", "1")]),
      upgrade("example.d4", [set("environment.E", "1")]),
    ];
    await write(web());
    const conflicts = async () =>
      Object.fromEntries((await list(entries)).map(({ id, conflictsWith }) => [id, conflictsWith]));
    expect(await conflicts()).toEqual({
      "example.c1": ["example.c2"],
      "example.c2": ["example.c1", "example.c3"],
      "example.c3": ["example.c2"],
      "example.d4": undefined,
    });

    await run(entries, { id: "example.c2", dismiss: true });
    expect(await list(entries)).toMatchObject([
      { id: "example.c1", status: "pending" },
      { id: "example.c2", status: "dismissed" },
      { id: "example.c3", status: "pending" },
      { id: "example.d4", status: "pending" },
    ]);
    expect(Object.values(await conflicts())).toEqual([undefined, undefined, undefined, undefined]);

    await run(entries, { id: "example.c1" });
    expect(await list(entries)).toMatchObject([
      { id: "example.c3", changes: [set("services.web.environment.D", "1")] },
      { id: "example.d4" },
    ]);
  });
});

describe("applying an upgrade", () => {
  const both = [upgrade("example.both", [set("extensions", ["gd"])])];

  test("writes every matched service together and keeps comments", async () => {
    await write(`# top
name: upgrades
services:
  web: # keep web
    type: php:8.3
  cli:
    type: php:8.3 # keep cli
`);
    const before = await read();
    const result = {
      id: "example.both",
      changed: true,
      filePath: file(),
      changes: [set("services.cli.extensions", ["gd"]), set("services.web.extensions", ["gd"])],
    };
    expect(await run(both, { id: "example.both", dryRun: true })).toEqual({ ...result, dryRun: true });
    expect(await read()).toBe(before);
    expect(await run(both, { id: "example.both" })).toEqual({ ...result, dryRun: false });
    expect(await read()).toBe(`# top
name: upgrades
services:
  web: # keep web
    type: php:8.3
    extensions:
      - gd
  cli:
    type: php:8.3 # keep cli
    extensions:
      - gd
`);
  });

  const setA = [upgrade("example.a", [set("environment.A", "1")])];
  const unsetOld = [upgrade("example.old", [unset("environment.OLD", "1")])];
  const old = `services:\n  web:\n${environment('OLD: "1"')}`;
  interface BlockedCase {
    readonly name: string;
    readonly entries: readonly Entry[];
    readonly base?: string;
    readonly local?: string;
    readonly dist?: string;
    readonly remediation: string;
  }
  test.each<BlockedCase>([
    ...[
      ["resets the parent", "    environment: !reset null\n"],
      ["replaces the parent", "    environment: !override\n      B: '1'\n"],
      ["resets the value", "    environment:\n      A: !reset null\n"],
    ].map(([name, body]) => ({
      name: `the local file ${name}, which no command can edit`,
      entries: setA,
      local: `services:\n  web:\n${body}`,
      remediation: 'Set `services.web.environment.A` to "1".',
    })),
    {
      name: "the value to remove is in the local file",
      entries: unsetOld,
      local: old,
      remediation: "`lando app:config:upgrade example.old --local`",
    },
    {
      name: "both files hold the value to remove",
      entries: unsetOld,
      base: environment('OLD: "1"'),
      local: old,
      remediation: "Remove `services.web.environment.OLD`",
    },
    {
      name: "the value to remove is in a file the command never writes",
      entries: unsetOld,
      dist: old,
      remediation: "Remove `services.web.environment.OLD`",
    },
  ])("writes nothing when $name", async ({ entries, base, local, dist, remediation }) => {
    await write(web(base));
    const source = local === undefined ? ".lando.dist.yml" : ".lando.local.yml";
    await write(local ?? dist ?? "", source);
    const error = await refused(entries, { id: entries[0]?.id ?? "" });
    expect(error).toMatchObject({
      _tag: "ConfigUpgradeBlockedError",
      file: file(),
      source: file(source),
      remediation: expect.stringContaining(remediation),
    });
    expect(error.message).toContain(file(source));
    expect(await read()).toBe(web(base));
    expect(await read(source)).toBe(local ?? dist ?? "");
    expect("remediation" in error && error.remediation.includes("--local` to write")).toBe(
      remediation.includes("--local"),
    );
  });

  test.each([
    { name: "the local file", base: web(), local: old, toLocal: true },
    {
      name: "the local file beside a templated Landofile",
      base: `template: mustache\n${web()}`,
      local: old,
      toLocal: true,
    },
    {
      name: "the local file beside a list-form environment",
      base: web("    environment:\n      - B=1\n"),
      local: old,
      toLocal: true,
    },
    {
      name: ".lando.yml beside a templated local file",
      base: web(environment('OLD: "1"')),
      local: "template: mustache\nservices:\n  web:\n    environment:\n      B: '1'\n",
      toLocal: false,
    },
  ])("the command it suggests works when the value is in $name", async ({ base, local, toLocal }) => {
    await write(base);
    await write(local, ".lando.local.yml");
    const suggested = `\`lando app:config:upgrade example.old${toLocal ? " --local" : ""}\` to write ${file(toLocal ? ".lando.local.yml" : ".lando.yml")}`;
    expect(await refused(unsetOld, { id: "example.old", local: !toLocal })).toMatchObject({
      _tag: "ConfigUpgradeBlockedError",
      remediation: expect.stringContaining(suggested),
    });
    expect(await run(unsetOld, { id: "example.old", local: toLocal })).toMatchObject({ changed: true });
    expect(await list(unsetOld)).toEqual([]);
  });

  test("--local writes the local file, and points back when the value is in .lando.yml", async () => {
    await write(web(environment('OLD: "1"')));
    expect(await refused(unsetOld, { id: "example.old", local: true })).toMatchObject({
      _tag: "ConfigUpgradeBlockedError",
      source: file(),
      remediation: expect.stringContaining("`lando app:config:upgrade example.old`"),
    });
    const original = await read();
    expect(await run(setA, { id: "example.a", local: true })).toMatchObject({
      changed: true,
      filePath: file(".lando.local.yml"),
      changes: [set("services.web.environment.A", "1")],
    });
    expect(await read()).toBe(original);
    expect(await list(setA)).toEqual([]);
  });

  const mixed = [
    upgrade("example.mixed", [
      set("environment.A", "1"),
      set("extensions", ["gd"]),
      unset("environment.OLD", "1"),
    ]),
  ];
  const steps = [
    'Set `services.web.environment.A` to "1".',
    'Set `services.web.extensions` to ["gd"].',
    "Remove `services.web.environment.OLD`.",
  ];

  test.each([
    ["a template", `template: mustache\n${web(environment('OLD: "1"'))}`, "NotImplementedError"],
    [
      "services sharing one anchor",
      `${web(`    environment: &shared\n      OLD: "1"\n`)}  cli:\n    type: php:8.3\n    environment: *shared\n`,
      "LandofileWriteValidationError",
    ],
    ["a list-form environment", web("    environment:\n      - OLD=1\n"), "LandofileWriteValidationError"],
  ])("gives the change to make by hand for %s", async (_name, text, _tag) => {
    await write(text);
    const error = await refused(mixed, { id: "example.mixed" });
    expect(error).toMatchObject({ _tag });
    const remediation = "remediation" in error ? String(error.remediation) : "";
    expect(remediation.split("\n")).toEqual(expect.arrayContaining(steps));
    expect(JSON.stringify(error)).not.toMatch(/batch|entry|app:config set/iu);
    expect(await read()).toBe(text);

    // A file the command cannot edit is no problem once nothing is left to change.
    const done = [upgrade("example.done", [set("type", "php:8.3")])];
    expect(await run(done, { id: "example.done" })).toMatchObject({ changed: false });
  });

  test("gives the change to make by hand in a trusted TypeScript Landofile", async () => {
    const source = `export default ${JSON.stringify({
      name: "upgrades",
      services: { web: { type: "php:8.3", environment: { OLD: "1" } } },
    })};\n`;
    await write(source, ".lando.ts");
    const error = await Effect.runPromise(
      provide(mixed, Effect.flip(appConfigUpgrade({ cwd: root, id: "example.mixed" }))).pipe(
        Effect.provide(approvedTypeScriptFixture(root)),
      ),
    );
    expect(error).toMatchObject({ _tag: "NotImplementedError", commandId: "app:config:upgrade" });
    const remediation = "remediation" in error ? String(error.remediation) : "";
    expect(remediation).toContain(file(".lando.ts"));
    expect(remediation.split("\n")).toEqual(expect.arrayContaining(steps));
    expect(`${error.message}\n${remediation}`).not.toMatch(/\.lando\.yml|app:config set/u);
    expect(await read(".lando.ts")).toBe(source);
    expect(await Bun.file(file()).exists()).toBe(false);
  });

  const retired = [
    upgrade("example.retired", [set("environment.A", "1"), unset("environment.OLD", "1")], {
      serviceTypes: ["php"],
    }),
  ];
  test.each([
    ["an alias", "    environment: *shared\n"],
    ["a merge", "    environment:\n      <<: *shared\n      B: '1'\n"],
  ])("refuses when %s carries the change to a service it does not match", async (_name, worker) => {
    const text = `${web(`    environment: &shared\n      OLD: "1"\n`)}  worker:\n    type: node:22\n${worker}`;
    await write(text);
    for (const dryRun of [true, false]) {
      const error = await refused(retired, { id: "example.retired", dryRun });
      expect(error).toMatchObject({
        _tag: "LandofileWriteValidationError",
        file: file(),
        issues: [{ reason: "anchor-or-alias" }],
      });
      expect("remediation" in error && error.remediation.split("\n")).toEqual(
        expect.arrayContaining([
          'Set `services.web.environment.A` to "1".',
          "Remove `services.web.environment.OLD`.",
        ]),
      );
    }
    expect(await read()).toBe(text);
  });

  test("edits an anchor that only the matched service uses", async () => {
    await write(`${web(`    environment: &shared\n      OLD: "1"\n`)}  worker:\n    type: node:22\n`);
    expect(await run(retired, { id: "example.retired" })).toMatchObject({ changed: true });
    expect(Bun.YAML.parse(await read())).toMatchObject({ services: { web: { environment: { A: "1" } } } });
  });

  test("keeps the writer's own reason and path for a list-form environment", async () => {
    await write(web("    environment:\n      - OLD=1\n"));
    const error = await refused(retired, { id: "example.retired" });
    expect("issues" in error && error.issues).toMatchObject([
      { path: ["services", "web", "environment", "A"] },
    ]);
  });

  test("a Landofile at the size limit gets no steps, because no edit there would fit", async () => {
    const limit = 1024 * 1024;
    const text = web(environment('OLD: "1"'));
    await write(`${text}#${"x".repeat(limit - text.length - 2)}\n`);
    const error = await refused([upgrade("example.big", [set("environment.BIG", "value")])], {
      id: "example.big",
    });
    expect(error).toMatchObject({ issues: [{ reason: "document-too-large" }] });
    const remediation = "remediation" in error ? String(error.remediation) : "";
    expect(remediation).toContain("Make room in the config file");
    expect(remediation).not.toContain("by hand");
  });

  const variant = (when: boolean, body: string) =>
    `variants:\n  - when: ${when}\n    config:\n      services:\n        web:\n${body.replace(/^/gmu, "      ").trimEnd()}\n`;

  test("names the variant that holds the value to remove", async () => {
    const text = `${web()}${variant(true, environment('OLD: "1"'))}`;
    await write(text);
    const error = await refused(unsetOld, { id: "example.old" });
    expect(error).toMatchObject({ _tag: "ConfigUpgradeBlockedError", file: file(), source: file() });
    const at = "variants[0].config.services.web.environment.OLD";
    expect(error.message).toBe(
      `\`services.web.environment.OLD\` comes from \`${at}\` in ${file()}, so changing the service itself would not remove it. Nothing was written.`,
    );
    expect("remediation" in error && error.remediation.split("\n")).toContain(`Remove \`${at}\`.`);
    expect(await read()).toBe(text);
  });

  test("edits a service that only a variant defines there", async () => {
    const body = `    type: php:8.3\n${environment('OLD: "1"')}`;
    await write(`name: upgrades\n${variant(true, body)}`);
    expect(await run(retired, { id: "example.retired" })).toMatchObject({ changed: true });
    expect(Bun.YAML.parse(await read())).toEqual({
      name: "upgrades",
      variants: [{ when: true, config: { services: { web: { type: "php:8.3", environment: { A: "1" } } } } }],
    });
    expect(await list(retired)).toEqual([]);
  });

  test("an inactive variant does not block a write", async () => {
    await write(`${web(environment('OLD: "1"'))}${variant(false, environment('OLD: "1"'))}`);
    expect(await run(unsetOld, { id: "example.old" })).toMatchObject({ changed: true });
    expect(Bun.YAML.parse(await read())).toMatchObject({
      services: { web: { type: "php:8.3" } },
      variants: [{ config: { services: { web: { environment: { OLD: "1" } } } } }],
    });
    expect(await list(unsetOld)).toEqual([]);
  });

  test.each([
    ["an included file", "includes:\n  - ./shared.yml\n", "shared.yml", "services.web.environment.OLD"],
    ["a list entry", "", ".lando.dist.yml", "services.web.environment[1]"],
  ])("points at the authored place in %s", async (_name, include, name, at) => {
    await write(`${web()}${include}`);
    await write(
      at.endsWith("]")
        ? "services:\n  web:\n    environment:\n      - KEEP=1\n      - OLD=1\n"
        : `services:\n  web:\n${environment('OLD: "1"')}`,
      name,
    );
    const error = await refused(unsetOld, { id: "example.old" });
    expect(error).toMatchObject({ _tag: "ConfigUpgradeBlockedError", source: file(name) });
    expect("remediation" in error && error.remediation.split("\n")).toEqual([
      `Edit ${file(name)} by hand:`,
      `Remove \`${at}\`.`,
      "Then run `lando app:config:upgrade example.old` again.",
    ]);
  });

  test("an include nobody fetched is named, not fetched or pinned", async () => {
    const previous = globalThis.__landoEngineCompositionInputs;
    if (previous === undefined) throw new TypeError("Expected the test composition.");
    let fetches = 0;
    const sources = {
      git: {
        fetch: async ({ dest }: { readonly dest: string }) => {
          fetches++;
          await Bun.write(join(dest, "shared.yml"), `services:\n  web:\n${environment('OLD: "1"')}`);
          return { commit: "a".repeat(40) };
        },
      },
    };
    const { landofileRuntimeInputs: inputs } = previous;
    installEngineComposition({
      ...previous,
      landofileRuntimeInputs: {
        ...inputs,
        ports: { ...inputs.ports, resolveUserCacheRoot: () => file(".cache"), sources },
      },
      landofileSourcePorts: () => ({ sources }),
    });
    try {
      const text = `${web()}includes:\n  - source: github:acme/shared\n    path: shared.yml\n`;
      await write(text);
      for (const options of [{}, { id: "example.old", dryRun: true }, { id: "example.old" }])
        expect(await refused(unsetOld, options)).toMatchObject({
          _tag: "LandofileIncludeError",
          remediation: expect.stringContaining("lando app:includes:update"),
        });
      expect(fetches).toBe(0);
      expect(await Bun.file(file(".lando.lock.yml")).exists()).toBe(false);
      expect(await read()).toBe(text);
    } finally {
      installEngineComposition(previous);
    }
  });

  test("an unknown id fails without touching the app", async () => {
    await write(web());
    expect(await refused(setA, { id: "example.missing" })).toMatchObject({
      _tag: "ConfigUpgradeNotFoundError",
      id: "example.missing",
    });
  });
});

describe("the one-time notice", () => {
  const entries = [
    upgrade("example.a", [set("environment.A", "1")]),
    upgrade("example.b", [set("environment.B", "1")]),
  ];
  const notice = async (registered: readonly Entry[]) => {
    const shown: string[] = [];
    await Effect.runPromise(
      provide(
        registered,
        noticeConfigUpgrades(root, (upgrades) =>
          Effect.sync(() => shown.push(...upgrades.map(({ id }) => id))),
        ),
      ),
    );
    return shown;
  };

  test("reads the Landofile only when a registered upgrade is new to the app", async () => {
    await write(web());
    await run(entries, { id: "example.a", dismiss: true });
    expect(await notice(entries)).toEqual(["example.b"]);
    // Loading this file fails, so each empty notice below was decided without it.
    await write("name: [broken\n");
    expect(await notice(entries)).toEqual([]);
    expect(await notice([])).toEqual([]);
    await expect(notice([...entries, upgrade("example.new", [set("environment.N", "1")])])).rejects.toThrow();
  });

  test("an unreadable record warns on both the read and the write, and the notice still shows", async () => {
    await write(web());
    await run(entries, { id: "example.a", dismiss: true });
    const [path] = [...state.snapshot().keys()].filter((key) => key.endsWith("config-upgrades.json"));
    await Effect.runPromise(state.writeRaw(AbsolutePath.make(path ?? ""), "{broken"));
    expect(await notice(entries)).toEqual(["example.a", "example.b"]);
    expect(await Effect.runPromise(warnings.list)).toMatchObject(
      ["read", "write"].map((operation) => ({
        code: "LANDO_CONFIG_UPGRADE_STATE_UNAVAILABLE",
        context: { operation },
      })),
    );
  });

  test("recording a notice never downgrades a dismissal made while showing it", async () => {
    await write(web());
    await Effect.runPromise(
      provide(
        entries,
        noticeConfigUpgrades(root, () =>
          appConfigUpgrade({ cwd: root, id: "example.a", dismiss: true }).pipe(Effect.asVoid),
        ),
      ),
    );
    expect((await list(entries)).map(({ status }) => status)).toEqual(["dismissed", "pending"]);
  });
});
