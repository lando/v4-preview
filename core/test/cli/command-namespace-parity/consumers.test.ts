import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { readCliAppCommandCache } from "../../../src/cli/tooling-command-cache.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";
import {
  type AliasLayer,
  type ParityApp,
  type Verdict,
  advertisedOwner,
  aliasDisabled,
  builtIn,
  dispatchOwner,
  dispatchVerdict,
  helpTargetVerdict,
  helpVerdict,
  landofileYaml,
  makeParityApp,
  plugin,
  rebuildFailed,
  rebuildIndex,
  refused,
  rootHelpRows,
  runLando,
  task,
  unknown,
  via,
  writeGlobalAliases,
  writeLandofile,
} from "./fixtures.ts";

/**
 * Every consumer of command ownership gives the same answer for every token under every alias policy:
 * CLI dispatch, both targeted-help syntaxes (with how the token got there), and root help's catalog.
 * Each row's expected verdict is written from the specification, never computed by the resolver.
 */

/** A token's verdict, and the command root help advertises it for (undefined: help never names it). */
interface Expected {
  readonly verdict: Verdict;
  readonly row?: Verdict;
}

const listed = (verdict: Verdict): Expected => ({ verdict, row: verdict });
const unlisted = (verdict: Verdict): Expected => ({ verdict });
const listedAs = (verdict: Verdict, row: Verdict): Expected => ({ verdict, row });

/** Root help rows name a command, not how a token reached it. */
const rowVerdict = (verdict: Verdict): Verdict =>
  "owner" in verdict ? { owner: verdict.owner, id: verdict.id } : verdict;

/** Under no alias policy. */
const base: Readonly<Record<string, Expected>> = {
  deploy: unlisted(task("app:deploy", via.name("deploy"))),
  "app:deploy": listed(task("app:deploy", via.canonical("app:deploy"))),
  // A built-in alias outranks a task's bare name, which leaves the task its id.
  version: listed(builtIn("meta:version", via.alias("version"))),
  "app:version": listed(task("app:version", via.canonical("app:version"))),
  "meta:version": listed(builtIn("meta:version", via.canonical("meta:version"))),
  poweroff: listed(builtIn("apps:poweroff", via.alias("poweroff"))),
  // Internal tasks run by every spelling but are never listed.
  hidden: unlisted(task("app:hidden", via.name("hidden"))),
  "app:hidden": unlisted(task("app:hidden", via.canonical("app:hidden"))),
  // A disabled task keeps its id from the same-id plugin and refuses to run.
  off: unlisted(refused("ToolingDisabledError")),
  "app:off": unlisted(refused("ToolingDisabledError")),
  broken: unlisted(refused("BunShellScriptFrontMatterError")),
  "app:broken": listedAs(refused("BunShellScriptFrontMatterError"), task("app:broken")),
  // A plugin alias yields to a task's bare name.
  hey: listedAs(plugin("ext:greet", via.alias("hey")), plugin("ext:greet")),
  "ext:greet": listed(plugin("ext:greet", via.canonical("ext:greet"))),
  "ext:secret": unlisted(plugin("ext:secret", via.canonical("ext:secret"))),
  "db:export": listed(plugin("db:export", via.canonical("db:export"))),
  // A plugin id that spells a fixed built-in alias never routes.
  "share:list": listed(builtIn("app:share:list", via.fixed("share:list"))),
  "app:share:list": listed(builtIn("app:share:list", via.canonical("app:share:list"))),
  start: listed(builtIn("app:start", via.fixed("start"))),
  run: listed(builtIn("apps:scratch:run", via.fixed("run"))),
  create: listed(builtIn("apps:create", via.fixed("create"))),
  "scratch:foo": unlisted(unknown),
  "ext:make": listed(plugin("ext:make", via.canonical("ext:make"))),
  ship: unlisted(unknown),
  ver: unlisted(unknown),
  dump: unlisted(unknown),
  nope: unlisted(unknown),
};

const appCustom: AliasLayer = { custom: { ship: "app:deploy", ver: "meta:version", dump: "db:export" } };
const appCustomExpected = {
  ship: listed(task("app:deploy", via.app("ship"))),
  ver: listed(builtIn("meta:version", via.app("ver"))),
  dump: listed(plugin("db:export", via.app("dump"))),
};
const shipToDeploy = { ship: listed(task("app:deploy", via.app("ship"))) };

interface PolicyCase {
  readonly name: string;
  readonly app?: AliasLayer;
  readonly global?: AliasLayer;
  /** What rebuilding the index from the Landofile comes to. */
  readonly index: "fresh" | "rebuild-failed";
  readonly expected: Readonly<Record<string, Expected>>;
}

/** An app policy error fails every rebuild, so tasks report it; built-ins and plugin ids still answer. */
const unbuildable = (error: string): Readonly<Record<string, Expected>> => ({
  deploy: unlisted(rebuildFailed(error)),
  "app:deploy": unlisted(rebuildFailed(error)),
  "app:version": unlisted(rebuildFailed(error)),
  hidden: unlisted(rebuildFailed(error)),
  "app:hidden": unlisted(rebuildFailed(error)),
  off: unlisted(rebuildFailed(error)),
  "app:off": unlisted(rebuildFailed(error)),
  broken: unlisted(rebuildFailed(error)),
  "app:broken": unlisted(rebuildFailed(error)),
  // A bare name may be a task's, which only the failed rebuild could say.
  hey: unlisted(rebuildFailed(error)),
  ship: unlisted(rebuildFailed(error)),
  ver: unlisted(rebuildFailed(error)),
  dump: unlisted(rebuildFailed(error)),
  nope: unlisted(rebuildFailed(error)),
});

const cases: ReadonlyArray<PolicyCase> = [
  { name: "no alias policy", index: "fresh", expected: base },
  { name: "app custom bindings", app: appCustom, index: "fresh", expected: appCustomExpected },
  {
    name: "app disabled aliases",
    app: { excludes: ["version", "poweroff", "hey"] },
    index: "fresh",
    expected: {
      version: unlisted(aliasDisabled),
      poweroff: unlisted(aliasDisabled),
      hey: unlisted(aliasDisabled),
    },
  },
  {
    name: "global custom bindings",
    global: { custom: { ver: "meta:version", dump: "db:export" } },
    index: "fresh",
    expected: {
      ver: listed(builtIn("meta:version", via.global("ver"))),
      dump: listed(plugin("db:export", via.global("dump"))),
    },
  },
  {
    name: "global disabled aliases",
    global: { excludes: ["version"] },
    index: "fresh",
    expected: { version: unlisted(aliasDisabled) },
  },
  {
    name: "an app binding over a global binding of the same alias",
    global: { custom: { ver: "meta:version" } },
    app: { custom: { ver: "app:deploy" } },
    index: "fresh",
    expected: { ver: listed(task("app:deploy", via.app("ver"))) },
  },
  {
    name: "aliases switched off in the app",
    app: { enabled: false, custom: { ship: "app:deploy" } },
    index: "fresh",
    expected: {
      ship: unlisted(aliasDisabled),
      poweroff: unlisted(aliasDisabled),
      hey: unlisted(aliasDisabled),
      // `enabled: false` removes aliases, never a task's own name, which the alias no longer outranks.
      version: unlisted(task("app:version", via.name("version"))),
    },
  },
  {
    name: "omitted policy fields",
    app: { custom: { ship: "app:deploy" } },
    index: "fresh",
    expected: shipToDeploy,
  },
  {
    name: "explicit defaults: enabled true and excludes []",
    app: { enabled: true, excludes: [], custom: { ship: "app:deploy" } },
    index: "fresh",
    expected: shipToDeploy,
  },
  {
    name: "a custom binding of a disabled alias",
    app: { excludes: ["version"], custom: { version: "app:version" } },
    index: "fresh",
    expected: { version: listedAs(task("app:version", via.app("version")), task("app:version")) },
  },
  {
    name: "an app binding of a fixed alias",
    app: { custom: { start: "app:deploy" } },
    index: "rebuild-failed",
    expected: unbuildable("LandofileValidationError"),
  },
  {
    name: "an app binding of a reserved name",
    app: { custom: { run: "app:deploy" } },
    index: "rebuild-failed",
    expected: unbuildable("LandofileValidationError"),
  },
  {
    name: "a global binding to no command",
    global: { custom: { ship: "nope:thing" } },
    index: "fresh",
    // Only its own alias refuses, so every other command stays usable to repair it.
    expected: { ship: unlisted(refused("CommandAliasTargetError")) },
  },
];

let fixture: ParityApp;
beforeAll(async () => {
  fixture = await makeParityApp();
});
afterAll(async () => {
  await fixture.cleanup();
});

interface Observed {
  readonly dispatch: Verdict | "help" | "none";
  readonly help: Verdict;
  readonly helpFlag: Verdict;
  readonly row: Verdict | undefined;
}

test.each(cases)(
  "dispatch, targeted help, and root help agree on every token under $name",
  async ({ app, global, index, expected }) => {
    // Given the app under this policy, its index rebuilt from the Landofile
    await writeLandofile(fixture, app);
    await writeGlobalAliases(fixture, global);
    expect(await rebuildIndex(fixture)).toBe(index);
    const rows = await rootHelpRows(fixture);
    const rowsExpected = { ...base, ...expected };

    // When every consumer is asked about every token
    const observed: Record<string, Observed> = {};
    for (const token of Object.keys(rowsExpected)) {
      observed[token] = {
        dispatch: dispatchVerdict(await dispatchOwner(fixture, token)),
        help: helpTargetVerdict(await runLando(fixture, ["help", token, "--format=json"])),
        helpFlag: helpTargetVerdict(await runLando(fixture, [token, "--help", "--format=json"])),
        row: advertisedOwner(rows, token),
      };
    }

    // Then each gives the verdict the specification does
    const want = Object.fromEntries(
      Object.entries(rowsExpected).map(([token, { verdict, row }]): [string, Observed] => [
        token,
        {
          dispatch: verdict,
          help: helpVerdict(verdict),
          helpFlag: helpVerdict(verdict),
          row: row === undefined ? undefined : rowVerdict(row),
        },
      ]),
    );
    if (process.env.PARITY_DEBUG)
      for (const token of Object.keys(want))
        for (const key of ["dispatch", "help", "helpFlag", "row"] as const)
          if (JSON.stringify(observed[token]?.[key]) !== JSON.stringify(want[token]?.[key]))
            console.log(
              `${token} ${key}: want ${JSON.stringify(want[token]?.[key])} got ${JSON.stringify(observed[token]?.[key])}`,
            );
    expect(observed).toEqual(want);
  },
  60_000,
);

test.each([
  { token: "create", owner: "apps:create" },
  { token: "scratch:foo", owner: "reserved for Lando's scratch commands" },
])(
  "$token names the built-in that reserves it and drops the plugin alias that claims it",
  async ({ token, owner }) => {
    // Given the app, whose plugin command ext:make claims the reserved name as an alias
    await writeLandofile(fixture, undefined);
    expect(await rebuildIndex(fixture)).toBe("fresh");

    // When the name is run, and asked about with both help syntaxes
    const runs = [
      await runLando(fixture, [token, "--format=json"]),
      await runLando(fixture, ["help", token, "--format=json"]),
      await runLando(fixture, [token, "--help", "--format=json"]),
    ];
    const catalog: { readonly result: { readonly pluginMetadata: { readonly diagnostics?: unknown } } } =
      JSON.parse((await runLando(fixture, ["help", "--format=json"])).stdout);

    // A registered command wins its alias. A reserved prefix without a command stays unavailable.
    if (token === "create") {
      expect(JSON.parse(runs[0]?.stdout ?? "")).toMatchObject({
        command: owner,
        error: { _tag: "InteractionRequiredError" },
      });
      for (const help of runs.slice(1))
        expect(helpTargetVerdict(help)).toEqual(helpVerdict(builtIn(owner, via.fixed(token))));
    } else
      for (const run of runs) {
        const envelope: { readonly error: { readonly _tag: string; readonly remediation: string } } =
          JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
        expect(envelope.error._tag).toBe("UnknownCommandError");
        expect(envelope.error.remediation).toContain(owner);
      }
    // And the plugin's claim is reported as a conflict that core wins
    expect(catalog.result.pluginMetadata.diagnostics).toContainEqual(
      expect.objectContaining({
        _tag: "CommandAliasConflictError",
        winner: token === "create" ? { source: "built-in", commandId: owner } : { source: "core" },
        loser: expect.objectContaining({ commandId: "ext:make" }),
        message: expect.stringContaining(`Alias ${token} for ext:make`),
      }),
    );
  },
);

test("on a stale index whose Landofile no longer loads, every consumer follows the app policy the index recorded", async () => {
  // Given an index built while the app disabled the version alias, and a Landofile that no longer loads
  await writeLandofile(fixture, { excludes: ["version"] });
  expect(await rebuildIndex(fixture)).toBe("fresh");
  await writeFile(join(fixture.app, ".lando.yml"), "name: parity\ntooling: [\n");
  const rows = await rootHelpRows(fixture);

  // When each consumer is asked about the disabled alias and an untouched one
  const observed: Record<string, Observed> = {};
  for (const token of ["version", "poweroff"])
    observed[token] = {
      dispatch: dispatchVerdict(await dispatchOwner(fixture, token)),
      help: helpTargetVerdict(await runLando(fixture, ["help", token, "--format=json"])),
      helpFlag: helpTargetVerdict(await runLando(fixture, [token, "--help", "--format=json"])),
      row: advertisedOwner(rows, token),
    };

  // Then root help hides the alias exactly where dispatch refuses it: the app moved it when Lando last
  // read the Landofile, which now won't load, so Lando can't tell what it runs
  const poweroff = builtIn("apps:poweroff", via.alias("poweroff"));
  const unresolved = refused("CommandAliasUnresolvedError");
  expect(observed).toEqual({
    version: { dispatch: unresolved, help: unresolved, helpFlag: unresolved, row: undefined },
    poweroff: { dispatch: poweroff, help: poweroff, helpFlag: poweroff, row: rowVerdict(poweroff) },
  });
});

test.each([
  {
    name: "aliases switched off, so the task named version may own it",
    recorded: { enabled: false } satisfies AliasLayer,
    // The app moved version when Lando last read the Landofile, which now won't load, so Lando can't
    // tell what it runs and refuses rather than run the built-in.
    version: refused("CommandAliasUnresolvedError"),
  },
  {
    name: "no alias policy, so the built-in still owns it",
    recorded: undefined,
    // A broken app still runs the built-in, as teardown on a broken app needs.
    version: builtIn("meta:version", via.alias("version")),
  },
])(
  "on a stale index recording $name, a failed rebuild leaves version to that policy",
  async ({ recorded, version }) => {
    // Given an index built under the recorded policy, and a Landofile that no longer loads
    await writeLandofile(fixture, recorded);
    expect(await rebuildIndex(fixture)).toBe("fresh");
    const broken = () => writeFile(join(fixture.app, ".lando.yml"), "name: [parity\n");
    await broken();

    // When version is dispatched and asked about with both help syntaxes
    const dispatch = dispatchVerdict(await dispatchOwner(fixture, "version"));
    await broken();
    const help = helpTargetVerdict(await runLando(fixture, ["help", "version", "--format=json"]));
    await broken();
    const helpFlag = helpTargetVerdict(await runLando(fixture, ["version", "--help", "--format=json"]));

    // Then each follows the recorded policy layered over the global one, never the global one alone
    expect({ dispatch, help, helpFlag }).toEqual({
      dispatch: version,
      help: helpVerdict(version),
      helpFlag: helpVerdict(version),
    });
  },
);

/** The app's index as a command that never rebuilds it sees it. */
const indexStatus = async () =>
  (
    await Effect.runPromise(
      readCliAppCommandCache({ rebuild: false }).pipe(
        Effect.provideService(CliInvocation, fixture.context()),
      ),
    )
  ).status;

test.each([
  { state: "stale", landofile: () => `${landofileYaml(undefined)}# edited\n`, after: "stale" },
  { state: "broken", landofile: () => "name: [parity\n", after: "stale" },
])(
  "with a $state index, a global binding to a plugin routes there without waiting on the index",
  async ({ landofile, after }) => {
    // Given a global binding of dump to the bundled db:export, and an index that isn't fresh
    await writeGlobalAliases(fixture, { custom: { dump: "db:export" } });
    try {
      await writeLandofile(fixture, undefined);
      expect(await rebuildIndex(fixture)).toBe("fresh");
      const enter = () => writeFile(join(fixture.app, ".lando.yml"), landofile());
      await enter();

      // When dump is dispatched and asked about with both help syntaxes
      const dispatch = dispatchVerdict(await dispatchOwner(fixture, "dump"));
      const index = await indexStatus();
      await enter();
      const help = helpTargetVerdict(await runLando(fixture, ["help", "dump", "--format=json"]));
      await enter();
      const helpFlag = helpTargetVerdict(await runLando(fixture, ["dump", "--help", "--format=json"]));

      // Then the plugin answers, as no task can hold a token a global binding gives a plugin
      const dump = plugin("db:export", via.global("dump"));
      expect({ dispatch, help, helpFlag, index }).toEqual({
        dispatch: dump,
        help: dump,
        helpFlag: dump,
        index: after,
      });
    } finally {
      await writeGlobalAliases(fixture, undefined);
    }
  },
);

test("with a broken Landofile, a global binding to a missing plugin refuses that alias alone", async () => {
  // Given a global binding of dump to a plugin command nobody installed, and a Landofile that won't load
  await writeGlobalAliases(fixture, { custom: { dump: "ext:missing" } });
  try {
    await writeLandofile(fixture, undefined);
    expect(await rebuildIndex(fixture)).toBe("fresh");
    await writeFile(join(fixture.app, ".lando.yml"), "name: [parity\n");

    // When dump and an untouched built-in alias are dispatched
    const dump = dispatchVerdict(await dispatchOwner(fixture, "dump"));
    const poweroff = dispatchVerdict(await dispatchOwner(fixture, "poweroff"));

    // Then dump refuses with its binding's error, and the built-in still runs
    expect({ dump, poweroff }).toEqual({
      dump: refused("CommandAliasTargetError"),
      poweroff: builtIn("apps:poweroff", via.alias("poweroff")),
    });
  } finally {
    await writeGlobalAliases(fixture, undefined);
  }
});

test.each(["stale", "broken"] as const)(
  "with a %s index, a global binding to a built-in such as app:start routes there without the index",
  async (state) => {
    // Given a global binding of up to the built-in app:start, and an index that isn't fresh
    await writeGlobalAliases(fixture, { custom: { up: "app:start" } });
    try {
      await writeLandofile(fixture, undefined);
      expect(await rebuildIndex(fixture)).toBe("fresh");
      const enter = () =>
        writeFile(
          join(fixture.app, ".lando.yml"),
          state === "stale" ? `${landofileYaml(undefined)}# edited\n` : "name: [parity\n",
        );
      await enter();

      // When up is dispatched and asked about with both help syntaxes
      const dispatch = dispatchVerdict(await dispatchOwner(fixture, "up"));
      const index = await indexStatus();
      await enter();
      const help = helpTargetVerdict(await runLando(fixture, ["help", "up", "--format=json"]));
      await enter();
      const helpFlag = helpTargetVerdict(await runLando(fixture, ["up", "--help", "--format=json"]));

      // Then the built-in answers, as no task can hold a token a global binding gives a built-in
      const up = builtIn("app:start", via.global("up"));
      expect({ dispatch, help, helpFlag, index }).toEqual({
        dispatch: up,
        help: up,
        helpFlag: up,
        index: "stale",
      });
    } finally {
      await writeGlobalAliases(fixture, undefined);
    }
  },
);

test.each([
  {
    name: "a custom binding of a disabled alias",
    global: undefined,
    app: { excludes: ["version"], custom: { version: "app:deploy" } } satisfies AliasLayer,
    // A binding wins over `excludes`, so the rebuilt index routes it.
    version: task("app:deploy", via.app("version")),
  },
  {
    name: "aliases switched off over a global disabled list",
    global: { excludes: ["version"] } satisfies AliasLayer,
    app: { enabled: false } satisfies AliasLayer,
    // With aliases off the inherited `excludes` list is moot, and the task keeps its own name.
    version: task("app:version", via.name("version")),
  },
])(
  "on a stale index that recorded $name, version is never a finally disabled alias",
  async ({ global, app, version }) => {
    // Given an index built under the policy, and a Landofile edited since
    await writeGlobalAliases(fixture, global);
    try {
      await writeLandofile(fixture, app);
      expect(await rebuildIndex(fixture)).toBe("fresh");
      await writeFile(join(fixture.app, ".lando.yml"), `${landofileYaml(app)}# edited\n`);
      // When version is dispatched, then the rebuilt index routes it by the policy
      expect(dispatchVerdict(await dispatchOwner(fixture, "version"))).toEqual(version);
    } finally {
      await writeGlobalAliases(fixture, undefined);
    }
  },
);
