import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import * as composedAliasPolicy from "../../../src/cli/composed-alias-policy.ts";
import { HostProxyCall } from "../../../src/cli/host-proxy/call-context.ts";
import {
  type AliasLayer,
  type ParityApp,
  type Verdict,
  advertisedOwner,
  aliasDisabled,
  builtIn,
  commandVerdict,
  helpTargetVerdict,
  helpVerdict,
  indexBytes,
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
} from "./fixtures.ts";

/**
 * Consumers agree with each other in every state the app's command index can be in, and each state
 * follows its documented rule: a fresh index answers alone; a stale or missing one answers by the
 * composed Landofile policy read once, rebuilding only for what a task, script, or nothing may hold;
 * a Landofile that won't load falls back to the global policy only where the last index agrees; a
 * failed rebuild is never remembered; and a host-proxy call neither reads the Landofile nor rebuilds.
 */

/** The policy the index was built from. */
const indexed: AliasLayer = { disabled: ["poweroff"], custom: { ship: "app:deploy", ver: "meta:version" } };
/** The policy the Landofile says now. */
const edited: AliasLayer = { disabled: ["version"], custom: { ver: "app:deploy", dump: "db:export" } };

/** A token's verdict, whether answering it rebuilt the index, and how often it read the composed policy. */
interface Expected {
  readonly verdict: Verdict;
  readonly rebuilt: boolean;
  readonly reads: number;
}

const answered = (verdict: Verdict, reads = 0): Expected => ({ verdict, rebuilt: false, reads });
const afterRebuild = (verdict: Verdict): Expected => ({ verdict, rebuilt: true, reads: 1 });

const freshExpected: Readonly<Record<string, Expected>> = {
  version: answered(builtIn("meta:version", via.alias("version"))),
  poweroff: answered(aliasDisabled),
  ver: answered(builtIn("meta:version", via.app("ver"))),
  ship: answered(task("app:deploy", via.app("ship"))),
  dump: answered(unknown),
  deploy: answered(task("app:deploy", via.name("deploy"))),
  hey: answered(plugin("ext:greet", via.alias("hey"))),
  "db:export": answered(plugin("db:export", via.canonical("db:export"))),
  "ext:greet": answered(plugin("ext:greet", via.canonical("ext:greet"))),
  "ext:hi": answered(plugin("ext:greet", via.alias("ext:hi"))),
  "ext:wave": answered(task("app:ext:wave", via.name("ext:wave"))),
  "app:deploy": answered(task("app:deploy", via.canonical("app:deploy"))),
  "app:off": answered(refused("ToolingDisabledError")),
  start: answered(builtIn("app:start", via.fixed("start"))),
  "app:start": answered(builtIn("app:start", via.canonical("app:start"))),
  nope: answered(unknown),
};

/** The edited policy takes effect on the next command; only what a task may hold rebuilds the index. */
const editedExpected: Readonly<Record<string, Expected>> = {
  version: answered(aliasDisabled, 1),
  poweroff: answered(builtIn("apps:poweroff", via.alias("poweroff")), 1),
  ver: afterRebuild(task("app:deploy", via.app("ver"))),
  ship: afterRebuild(unknown),
  dump: afterRebuild(plugin("db:export", via.app("dump"))),
  deploy: afterRebuild(task("app:deploy", via.name("deploy"))),
  hey: afterRebuild(plugin("ext:greet", via.alias("hey"))),
  "db:export": afterRebuild(plugin("db:export", via.canonical("db:export"))),
  "ext:greet": afterRebuild(plugin("ext:greet", via.canonical("ext:greet"))),
  "ext:hi": afterRebuild(plugin("ext:greet", via.alias("ext:hi"))),
  "ext:wave": afterRebuild(task("app:ext:wave", via.name("ext:wave"))),
  "app:deploy": afterRebuild(task("app:deploy", via.canonical("app:deploy"))),
  "app:off": afterRebuild(refused("ToolingDisabledError")),
  // Fixed aliases and canonical built-in ids never read the Landofile.
  start: answered(builtIn("app:start", via.fixed("start"))),
  "app:start": answered(builtIn("app:start", via.canonical("app:start"))),
  nope: afterRebuild(unknown),
};

const loadError = "LandofileParseError";
/**
 * The Landofile won't load. Where the last index left a token as the global policy alone does, that
 * policy routes it; where the app had moved it, a built-in alias refuses and anything else reports
 * the load error from the rebuild it tries.
 */
const brokenExpected: Readonly<Record<string, Expected>> = {
  version: answered(builtIn("meta:version", via.alias("version")), 1),
  poweroff: answered(refused("CommandAliasUnresolvedError"), 1),
  ver: answered(rebuildFailed(loadError), 1),
  ship: answered(rebuildFailed(loadError), 1),
  dump: answered(rebuildFailed(loadError), 1),
  deploy: answered(rebuildFailed(loadError), 1),
  hey: answered(rebuildFailed(loadError), 1),
  // A plugin's canonical id outside `app:` outranks every task name, so the plugin answers despite
  // the failed rebuild; a plugin alias, a task's colon name, and an `app:` id could each be a task's.
  "db:export": answered(plugin("db:export", via.canonical("db:export")), 1),
  "ext:greet": answered(plugin("ext:greet", via.canonical("ext:greet")), 1),
  "ext:hi": answered(rebuildFailed(loadError), 1),
  "ext:wave": answered(rebuildFailed(loadError), 1),
  "app:deploy": answered(rebuildFailed(loadError), 1),
  "app:off": answered(rebuildFailed(loadError), 1),
  start: answered(builtIn("app:start", via.fixed("start"))),
  "app:start": answered(builtIn("app:start", via.canonical("app:start"))),
  nope: answered(rebuildFailed(loadError), 1),
};

const denied = refused("HostProxyCommandNotAllowedError");
/** A host-proxy call routes built-in aliases by the last index's policy and admits nothing else. */
const hostProxyExpected: Readonly<Record<string, Expected>> = {
  version: answered(builtIn("meta:version", via.alias("version"))),
  poweroff: answered(denied),
  ver: answered(builtIn("meta:version", via.app("ver"))),
  ship: answered(denied),
  dump: answered(denied),
  deploy: answered(denied),
  hey: answered(denied),
  "db:export": answered(denied),
  "ext:greet": answered(denied),
  "ext:hi": answered(denied),
  "ext:wave": answered(denied),
  "app:deploy": answered(denied),
  "app:off": answered(denied),
  start: answered(builtIn("app:start", via.fixed("start"))),
  "app:start": answered(builtIn("app:start", via.canonical("app:start"))),
  nope: answered(denied),
};

let fixture: ParityApp;
let indexedBytes: Uint8Array;
const reads = spyOn(composedAliasPolicy, "readComposedAliasPolicy");

beforeAll(async () => {
  fixture = await makeParityApp();
  await writeGlobalAliases(fixture, undefined);
  await writeFile(join(fixture.app, ".lando.yml"), landofileYaml(indexed));
  expect(await rebuildIndex(fixture)).toBe("fresh");
  const bytes = await indexBytes(fixture);
  if (bytes === undefined) throw new Error("The fixture index was not written");
  indexedBytes = bytes;
});
afterAll(async () => {
  reads.mockRestore();
  await fixture.cleanup();
});
afterEach(() => {
  reads.mockClear();
});

type IndexState = "fresh" | "stale" | "missing" | "broken";

/** The index as the state left it, to tell whether answering a token rebuilt it. */
let entered: Uint8Array | undefined;

/** Put the app in `state`: a fresh index, the index built from `indexed` beside an edited or broken Landofile, or none. */
const enter = async (state: IndexState) => {
  const landofile = {
    fresh: landofileYaml(indexed),
    stale: landofileYaml(edited),
    missing: landofileYaml(edited),
    broken: "name: [parity\n",
  }[state];
  await writeFile(join(fixture.app, ".lando.yml"), landofile);
  if (state === "missing") await rm(fixture.indexPath, { force: true });
  else if (state === "fresh") await rebuildIndex(fixture);
  else await Bun.write(fixture.indexPath, indexedBytes);
  entered = await indexBytes(fixture);
  reads.mockClear();
};

const changedIndex = async () => {
  const bytes = await indexBytes(fixture);
  return entered === undefined || bytes === undefined
    ? entered !== bytes
    : !Buffer.from(bytes).equals(entered);
};

interface Observed {
  readonly dispatch: Expected;
  readonly help: Verdict;
  readonly helpFlag: Verdict;
}

/** What root help advertises each token for in a state; a token it doesn't name is absent. */
const freshRows = {
  version: builtIn("meta:version"),
  ver: builtIn("meta:version"),
  ship: task("app:deploy"),
  hey: plugin("ext:greet"),
  "db:export": plugin("db:export"),
  "ext:greet": plugin("ext:greet"),
  "ext:hi": plugin("ext:greet"),
  "app:deploy": task("app:deploy"),
  start: builtIn("app:start"),
  "app:start": builtIn("app:start"),
};
/** Root help rebuilds a stale or missing index, so it lists the edited policy's spellings. */
const editedRows = {
  poweroff: builtIn("apps:poweroff"),
  ver: task("app:deploy"),
  dump: plugin("db:export"),
  hey: plugin("ext:greet"),
  "db:export": plugin("db:export"),
  "ext:greet": plugin("ext:greet"),
  "ext:hi": plugin("ext:greet"),
  "app:deploy": task("app:deploy"),
  start: builtIn("app:start"),
  "app:start": builtIn("app:start"),
};
/** Without the Landofile, root help advertises only what the global policy routes and the app left alone. */
const brokenRows = {
  version: builtIn("meta:version"),
  "db:export": plugin("db:export"),
  "ext:greet": plugin("ext:greet"),
  start: builtIn("app:start"),
  "app:start": builtIn("app:start"),
};

test.each([
  { state: "fresh", expected: freshExpected, rows: freshRows },
  { state: "stale", expected: editedExpected, rows: editedRows },
  { state: "missing", expected: editedExpected, rows: editedRows },
  { state: "broken", expected: brokenExpected, rows: brokenRows },
] as const)(
  "with a $state index, dispatch, targeted help, and root help follow its rule",
  async ({ state, expected, rows }) => {
    const observed: Record<string, Observed> = {};
    for (const token of Object.keys(expected)) {
      await enter(state);
      const verdict = await commandVerdict(fixture, token);
      const dispatch = { verdict, rebuilt: await changedIndex(), reads: reads.mock.calls.length };
      await enter(state);
      const help = helpTargetVerdict(await runLando(fixture, ["help", token, "--format=json"]));
      await enter(state);
      const helpFlag = helpTargetVerdict(await runLando(fixture, [token, "--help", "--format=json"]));
      observed[token] = { dispatch, help, helpFlag };
    }
    await enter(state);
    const helpRows = await rootHelpRows(fixture);
    const advertised = Object.fromEntries(
      Object.keys(expected).flatMap((token) => {
        const owner = advertisedOwner(helpRows, token);
        return owner === undefined ? [] : [[token, owner]];
      }),
    );

    expect({ observed, advertised }).toEqual({
      observed: Object.fromEntries(
        Object.entries(expected).map(([token, want]): [string, Observed] => [
          token,
          { dispatch: want, help: helpVerdict(want.verdict), helpFlag: helpVerdict(want.verdict) },
        ]),
      ),
      advertised: rows,
    });
  },
  60_000,
);

test.each(["stale", "missing"] as const)(
  "with a %s index and aliases switched off in the app, version reaches the task named version",
  async (state) => {
    // `enabled: false` removes aliases, never a task's own name, so the fresh index decides the token.
    const enterAliasesOff = async () => {
      await writeFile(join(fixture.app, ".lando.yml"), landofileYaml({ enabled: false }));
      if (state === "missing") await rm(fixture.indexPath, { force: true });
      else await Bun.write(fixture.indexPath, indexedBytes);
    };
    const expected = task("app:version", via.name("version"));
    await enterAliasesOff();
    const dispatch = await commandVerdict(fixture, "version");
    await enterAliasesOff();
    const help = helpTargetVerdict(await runLando(fixture, ["help", "version", "--format=json"]));
    await enterAliasesOff();
    const helpFlag = helpTargetVerdict(await runLando(fixture, ["version", "--help", "--format=json"]));
    expect({ dispatch, help, helpFlag }).toEqual({
      dispatch: expected,
      help: helpVerdict(expected),
      helpFlag: helpVerdict(expected),
    });
  },
  60_000,
);

test.each(["stale", "missing"] as const)(
  "with a %s index, aliases switched off, and a rebuild that fails, version fails closed with the rebuild's error",
  async (state) => {
    // The Landofile loads, so its policy switches aliases off and the task named version may own the
    // token; the reserved task name `run` fails the rebuild that would decide it.
    const landofile = [
      landofileYaml({ enabled: false }),
      "  run:",
      '    service: ":host"',
      "    cmd: echo run",
      "",
    ].join("\n");
    const enterFailing = async () => {
      await writeFile(join(fixture.app, ".lando.yml"), landofile);
      if (state === "missing") await rm(fixture.indexPath, { force: true });
      else await Bun.write(fixture.indexPath, indexedBytes);
    };
    const expected = rebuildFailed("LandofileValidationError");
    await enterFailing();
    const dispatch = await commandVerdict(fixture, "version");
    await enterFailing();
    const help = helpTargetVerdict(await runLando(fixture, ["help", "version", "--format=json"]));
    await enterFailing();
    const helpFlag = helpTargetVerdict(await runLando(fixture, ["version", "--help", "--format=json"]));
    expect({ dispatch, help, helpFlag }).toEqual({
      dispatch: expected,
      help: helpVerdict(expected),
      helpFlag: helpVerdict(expected),
    });
  },
  60_000,
);

test("with a broken Landofile, help on a built-in never lists a spelling the last index had moved", async () => {
  // The last index bound `ver` to meta:version, which the global policy alone doesn't, so `lando ver`
  // can't be routed without the Landofile; `version` itself is unmoved and still routes.
  const spellings = (stdout: string): ReadonlyArray<string> => {
    const target: { readonly typeable: string; readonly extras: ReadonlyArray<string> } = JSON.parse(
      stdout.trim().split("\n").at(-1) ?? "",
    ).result.target;
    return [target.typeable, ...target.extras];
  };
  await enter("broken");
  const dispatch = await commandVerdict(fixture, "ver");
  await enter("broken");
  const help = spellings((await runLando(fixture, ["help", "version", "--format=json"])).stdout);
  await enter("broken");
  const helpFlag = spellings((await runLando(fixture, ["version", "--help", "--format=json"])).stdout);
  await enter("broken");
  const row = (await rootHelpRows(fixture)).find((entry) => entry.canonicalId === "meta:version");
  // Then every surface names it by the spellings dispatch routes, as root help does
  const routed = ["version", "meta:version"];
  expect({ dispatch, help, helpFlag, row: row === undefined ? [] : [row.typeable, ...row.extras] }).toEqual({
    dispatch: rebuildFailed(loadError),
    help: routed,
    helpFlag: routed,
    row: routed,
  });
});

test.each([
  {
    layer: "global",
    global: { custom: { dump: "db:export" } } satisfies AliasLayer,
    app: undefined,
    // No task can hold a token a global binding gives a plugin, so the failed rebuild doesn't block it.
    expected: plugin("db:export", via.global("dump")),
  },
  {
    layer: "app",
    global: undefined,
    app: { custom: { dump: "db:export" } } satisfies AliasLayer,
    // The app layer moved dump, and only the rebuilt index validates its bindings.
    expected: rebuildFailed("LandofileValidationError"),
  },
])("a $layer binding of dump to a plugin, when the rebuild fails", async ({ global, app, expected }) => {
  // The Landofile loads, but the reserved task name `run` fails the rebuild.
  await writeGlobalAliases(fixture, global);
  try {
    const enterFailing = async () => {
      await writeFile(
        join(fixture.app, ".lando.yml"),
        [landofileYaml(app), "  run:", '    service: ":host"', "    cmd: echo run", ""].join("\n"),
      );
      await Bun.write(fixture.indexPath, indexedBytes);
    };
    await enterFailing();
    const dispatch = await commandVerdict(fixture, "dump");
    await enterFailing();
    const help = helpTargetVerdict(await runLando(fixture, ["help", "dump", "--format=json"]));
    await enterFailing();
    const helpFlag = helpTargetVerdict(await runLando(fixture, ["dump", "--help", "--format=json"]));
    expect({ dispatch, help, helpFlag }).toEqual({
      dispatch: expected,
      help: helpVerdict(expected),
      helpFlag: helpVerdict(expected),
    });
  } finally {
    await writeGlobalAliases(fixture, undefined);
  }
});

test.each([
  {
    name: "a custom binding of a disabled alias",
    global: undefined,
    app: { disabled: ["version"], custom: { version: "app:deploy" } } satisfies AliasLayer,
    // A binding wins over `disabled`, so the rebuilt index routes it.
    version: task("app:deploy", via.app("version")),
  },
  {
    name: "aliases switched off over a global disabled list",
    global: { disabled: ["version"] } satisfies AliasLayer,
    app: { enabled: false } satisfies AliasLayer,
    // With aliases off the inherited `disabled` list is moot, and the task keeps its own name.
    version: task("app:version", via.name("version")),
  },
])(
  "with a stale or missing index, an edit to $name takes effect on the next call",
  async ({ global, app, version }) => {
    await writeGlobalAliases(fixture, global);
    try {
      const observed: Record<string, Verdict> = {};
      for (const state of ["stale", "missing"] as const) {
        // Given the index built from `indexed`, beside a Landofile edited to the policy (or no index)
        await writeFile(join(fixture.app, ".lando.yml"), landofileYaml(app));
        if (state === "missing") await rm(fixture.indexPath, { force: true });
        else await Bun.write(fixture.indexPath, indexedBytes);
        // When version is dispatched
        observed[state] = await commandVerdict(fixture, "version");
      }
      // Then the rebuilt index routes it, never as a finally disabled alias
      expect(observed).toEqual({ stale: version, missing: version });
    } finally {
      await writeGlobalAliases(fixture, undefined);
    }
  },
);

test("fixing the Landofile after a failed rebuild takes effect on the next command", async () => {
  // Given a Landofile that won't load, so routing a task fails its rebuild
  await enter("broken");
  expect(await commandVerdict(fixture, "deploy")).toEqual(rebuildFailed(loadError));
  // When the Landofile is repaired
  await writeFile(join(fixture.app, ".lando.yml"), landofileYaml(edited));
  // Then the next command rebuilds and routes, with nothing of the failure remembered
  expect(await commandVerdict(fixture, "deploy")).toEqual(task("app:deploy", via.name("deploy")));
  expect(await commandVerdict(fixture, "ver")).toEqual(task("app:deploy", via.app("ver")));
});

const hostProxyDispatch = async (token: string): Promise<Verdict> => {
  try {
    return await commandVerdict(fixture, token, { hostProxy: true });
  } catch (error) {
    if (error instanceof Error && "_tag" in error && typeof error._tag === "string")
      return refused(error._tag);
    throw error;
  }
};

test("a host-proxy call with a stale index routes by the last index, never reading the Landofile or rebuilding", async () => {
  const observed: Record<string, Expected> = {};
  for (const token of Object.keys(hostProxyExpected)) {
    await enter("stale");
    const verdict = await hostProxyDispatch(token);
    observed[token] = { verdict, rebuilt: await changedIndex(), reads: reads.mock.calls.length };
  }
  expect(observed).toEqual(hostProxyExpected);
});

test.each([
  { argv: ["open", "--help"], target: builtIn("app:open", via.fixed("open")) },
  { argv: ["app:open", "--help"], target: builtIn("app:open", via.canonical("app:open")) },
])(
  "host-proxy help for `lando $argv` with a stale index never reads the Landofile",
  async ({ argv, target }) => {
    // Given a stale index, and a host-proxy call from the app's container
    await enter("stale");
    const call = Schema.decodeUnknownSync(HostProxyCall.members[0])({
      operation: "runLando",
      argv: [...argv, "--format=json"],
      env: {},
      app: { kind: "user", id: "parity", root: fixture.app },
      mount: { containerRoot: "/app", hostRoot: fixture.app },
      cwd: "/app",
      callId: "parity-call",
      depth: 0,
      callerService: "web",
    });
    // When
    const run = await runLando(fixture, call.argv, call);
    // Then help answers for the built-in without reading the composed policy or rebuilding
    expect(helpTargetVerdict(run)).toEqual(target);
    expect({ reads: reads.mock.calls.length, rebuilt: await changedIndex() }).toEqual({
      reads: 0,
      rebuilt: false,
    });
  },
);
