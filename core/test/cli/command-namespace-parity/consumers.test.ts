import { afterAll, beforeAll, expect, test } from "bun:test";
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
  makeParityApp,
  plugin,
  rebuildIndex,
  refused,
  rootHelpRows,
  runLando,
  task,
  unknown,
  via,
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
  // A reserved name no registered built-in answers yet is still never a plugin's or a task's.
  create: unlisted(unknown),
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
  readonly expected: Readonly<Record<string, Expected>>;
}

const cases: ReadonlyArray<PolicyCase> = [
  { name: "no alias policy", expected: base },
  { name: "app custom bindings", app: appCustom, expected: appCustomExpected },
  {
    name: "app disabled aliases",
    app: { disabled: ["version", "poweroff", "hey"] },
    expected: {
      version: unlisted(aliasDisabled),
      poweroff: unlisted(aliasDisabled),
      hey: unlisted(aliasDisabled),
    },
  },

  {
    name: "aliases switched off in the app",
    app: { enabled: false, custom: { ship: "app:deploy" } },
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
    expected: shipToDeploy,
  },
  {
    name: "explicit defaults: enabled true and disabled []",
    app: { enabled: true, disabled: [], custom: { ship: "app:deploy" } },
    expected: shipToDeploy,
  },
  {
    name: "a custom binding of a disabled alias",
    app: { disabled: ["version"], custom: { version: "app:version" } },
    expected: { version: listedAs(task("app:version", via.app("version")), task("app:version")) },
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
  async ({ app, expected }) => {
    // Given the app under this policy, its index rebuilt from the Landofile
    await writeLandofile(fixture, app);
    expect(await rebuildIndex(fixture)).toBe("fresh");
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
  { token: "create", owner: "reserved for apps:create" },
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

    // Then each refuses it as unknown, naming the built-in that reserves it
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
        winner: { source: "core" },
        loser: expect.objectContaining({ commandId: "ext:make" }),
        message: expect.stringContaining(`Alias ${token} for ext:make`),
      }),
    );
  },
);
