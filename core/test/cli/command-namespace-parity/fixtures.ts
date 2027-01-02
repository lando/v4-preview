import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveProjectPlugins } from "@lando/engine/testing/project-plugins";
import { runDiscoveryOperation } from "@lando/landofile/operation-scope";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Effect } from "effect";
import type { HelpTokenResolution } from "../../../src/cli/cli-help.ts";
import { readConfigCliGlobals } from "../../../src/cli/config-cli-globals.ts";
import type { HostProxyLandoCall } from "../../../src/cli/host-proxy/call-context.ts";
import type { InvocationOwner } from "../../../src/cli/invocation-owner.ts";
import { resolveInvocationOwner } from "../../../src/cli/invocation-owner.ts";
import { resolveInvocationHead } from "../../../src/cli/invocation-parse.ts";
import { createPluginCommandCatalog } from "../../../src/cli/plugin-command-catalog.ts";
import { runCli } from "../../../src/cli/run.ts";
import { readCliAppCommandCache } from "../../../src/cli/tooling-command-cache.ts";
import { CliInvocation, type CliInvocationContext } from "../../../src/runtime/invocation-context.ts";

/** A `commandAliases` layer as authored, in a Landofile or the global config. */
export interface AliasLayer {
  readonly enabled?: boolean;
  readonly excludes?: ReadonlyArray<string>;
  readonly custom?: Readonly<Record<string, string>>;
}

/**
 * What a typed token comes to, written from the specification for each consumer to agree with: a
 * command that runs it (with how the token reached it), a refusal by tagged error, a disabled alias,
 * a token nothing owns, or an index miss.
 */
export type Verdict =
  | {
      readonly owner: "built-in" | "tooling" | "plugin";
      readonly id: string;
      readonly resolution?: HelpTokenResolution;
    }
  | { readonly refused: string }
  | { readonly aliasDisabled: true }
  | { readonly unknown: true }
  | { readonly cacheMiss: string; readonly error: string };

export const builtIn = (id: string, resolution?: HelpTokenResolution): Verdict => ({
  owner: "built-in",
  id,
  ...(resolution === undefined ? {} : { resolution }),
});
export const task = (id: string, resolution?: HelpTokenResolution): Verdict => ({
  owner: "tooling",
  id,
  ...(resolution === undefined ? {} : { resolution }),
});
export const plugin = (id: string, resolution?: HelpTokenResolution): Verdict => ({
  owner: "plugin",
  id,
  ...(resolution === undefined ? {} : { resolution }),
});
export const refused = (tag: string): Verdict => ({ refused: tag });
export const aliasDisabled: Verdict = { aliasDisabled: true };
export const unknown: Verdict = { unknown: true };

/** How a token reached its command, as help's `resolution` reports it. */
export const via = {
  canonical: (typed: string): HelpTokenResolution => ({ typed, kind: "canonical", fixed: false }),
  alias: (typed: string): HelpTokenResolution => ({ typed, kind: "alias", fixed: false }),
  fixed: (typed: string): HelpTokenResolution => ({ typed, kind: "alias", fixed: true }),
  name: (typed: string): HelpTokenResolution => ({ typed, kind: "name", fixed: false }),
  app: (typed: string): HelpTokenResolution => ({ typed, kind: "custom", layer: "app", fixed: false }),
  global: (typed: string): HelpTokenResolution => ({ typed, kind: "custom", layer: "global", fixed: false }),
};

/** Targeted help renders a disabled alias as the unknown command it now is; everything else as dispatch. */
export const helpVerdict = (verdict: Verdict): Verdict =>
  "aliasDisabled" in verdict || "unknown" in verdict
    ? refused("UnknownCommandError")
    : "cacheMiss" in verdict
      ? refused(verdict.error)
      : verdict;

/** An index rebuild that failed with `error`, reported for the command the token selected. */
export const rebuildFailed = (error: string): Verdict => ({ cacheMiss: "rebuild-failed", error });

/** `commandAliases` as the block YAML a Landofile requires. */
const aliasesYaml = (layer: AliasLayer): string[] => [
  "commandAliases:",
  ...(layer.enabled === undefined ? [] : [`  enabled: ${layer.enabled}`]),
  ...(layer.excludes === undefined
    ? []
    : layer.excludes.length === 0
      ? ["  excludes: []"]
      : ["  excludes:", ...layer.excludes.map((token) => `    - ${JSON.stringify(token)}`)]),
  ...(layer.custom === undefined
    ? []
    : [
        "  custom:",
        ...Object.entries(layer.custom).map(
          ([token, target]) => `    ${JSON.stringify(token)}: ${JSON.stringify(target)}`,
        ),
      ]),
];

export interface ParityApp {
  readonly root: string;
  readonly app: string;
  readonly env: Record<string, string | undefined>;
  readonly cacheRoot: string;
  readonly indexPath: string;
  readonly context: () => CliInvocationContext & { readonly io: ReturnType<typeof createBufferedRendererIO> };
  readonly cleanup: () => Promise<void>;
}

/**
 * The app every row runs in. Its claims never change between rows: a public task `deploy`, a task
 * `version` whose name a built-in alias holds, an internal task `hidden`, a disabled task `off`, a
 * script `broken` whose front matter is malformed, a task `ext:wave` whose colon name sits in a plugin's
 * namespace, and an app plugin with `ext:greet` (aliases `hey`, `deploy`, and `ext:hi`), the hidden
 * `ext:secret`, `share:list` (the spelling of a fixed built-in alias), `app:off` (the id of the disabled
 * task), and `ext:make` (aliases `create` and `scratch:foo`, names Lando reserves for built-ins).
 * The bundled `db:export` plugin command is there too.
 */
export const landofileYaml = (appAliases: AliasLayer | undefined): string =>
  [
    "name: parity",
    ...(appAliases === undefined ? [] : aliasesYaml(appAliases)),
    "includes:",
    "  - source: ./ops.tasks.yml",
    "    kind: tooling",
    "    namespace: ops",
    "    internal: true",
    "    flatten: true",
    "tooling:",
    "  deploy:",
    '    service: ":host"',
    "    cmd: echo deploy",
    "  version:",
    '    service: ":host"',
    "    cmd: echo app-version",
    "  off:",
    '    service: ":host"',
    "    cmd: echo off",
    "    disabled: true",
    "  ext:wave:",
    '    service: ":host"',
    "    cmd: echo wave",
    "",
  ].join("\n");

const pluginModule = (ids: ReadonlyArray<string>) =>
  [
    'import { Schema } from "effect";',
    `export const commands = new Map(${JSON.stringify(ids)}.map((id) => [id, async () => ({`,
    '  id, namespace: id.split(":")[0], summary: `Run ${id}.`, bootstrap: "plugins",',
    "  resultSchema: Schema.String, run: () => Schema.decodeUnknownSync(Schema.String)(id),",
    "})]));",
    "",
  ].join("\n");

const installAppPlugin = async (app: string) => {
  const plugins = join(app, ".lando", "plugins");
  const path = join(plugins, "parity");
  const commands = [
    { id: "ext:greet", summary: "Run ext:greet.", topLevelAlias: ["hey", "deploy"], aliases: ["ext:hi"] },
    { id: "ext:secret", summary: "Run ext:secret.", hidden: true },
    { id: "share:list", summary: "Run share:list." },
    { id: "app:off", summary: "Run app:off." },
    { id: "ext:make", summary: "Run ext:make.", topLevelAlias: ["create"], aliases: ["scratch:foo"] },
  ];
  const manifest = {
    name: "@example/parity",
    version: "1.0.0",
    api: 4,
    entry: "index.ts",
    description: "Parity fixture commands.",
    contributes: { commands },
  };
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "package.json"), JSON.stringify({ landoPlugin: manifest }));
  await writeFile(join(path, "index.ts"), pluginModule(commands.map((command) => command.id)));
  await writeFile(
    join(plugins, "registry.json"),
    JSON.stringify({ [manifest.name]: { name: manifest.name, version: manifest.version, path } }),
  );
};

export const writeGlobalAliases = async (fixture: ParityApp, global: AliasLayer | undefined) =>
  writeFile(
    join(fixture.env.LANDO_USER_CONF_ROOT ?? "", "config.yml"),
    global === undefined ? "" : `${aliasesYaml(global).join("\n")}\n`,
  );

export const writeLandofile = (fixture: ParityApp, appAliases: AliasLayer | undefined) =>
  writeFile(join(fixture.app, ".lando.yml"), landofileYaml(appAliases));

export const makeParityApp = async (): Promise<ParityApp> => {
  const root = await mkdtemp(join(tmpdir(), "lando-namespace-parity-"));
  const app = join(root, "app");
  const env = {
    ...process.env,
    LANDO_USER_CACHE_ROOT: join(root, "cache"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
  };
  await mkdir(join(app, ".lando", "scripts"), { recursive: true });
  await mkdir(env.LANDO_USER_CONF_ROOT, { recursive: true });
  await writeFile(
    join(app, "ops.tasks.yml"),
    ["tooling:", "  hidden:", '    service: ":host"', "    cmd: echo hidden", ""].join("\n"),
  );
  await writeFile(
    join(app, ".lando", "scripts", "broken.bun.sh"),
    ["# ---", "# desc: [unterminated", "# ---", "echo broken", ""].join("\n"),
  );
  await installAppPlugin(app);
  await approveProjectPlugins(app, makeLandoPaths({ env }));
  const { appToolingCompilationCachePath } = await import("@lando/engine/cache/paths");
  const fixture: ParityApp = {
    root,
    app,
    env,
    cacheRoot: env.LANDO_USER_CACHE_ROOT,
    indexPath: appToolingCompilationCachePath(env.LANDO_USER_CACHE_ROOT, app),
    context: () => ({ cwd: app, env, io: createBufferedRendererIO(), setExitCode: () => undefined }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  return fixture;
};

/** Build the app's command index from its Landofile, as any command that needs it does. */
export const rebuildIndex = async (fixture: ParityApp): Promise<string> => {
  const receipt = await Effect.runPromise(
    readCliAppCommandCache({ rebuild: true }).pipe(Effect.provideService(CliInvocation, fixture.context())),
  );
  return receipt.status;
};

export const indexBytes = async (fixture: ParityApp): Promise<Uint8Array | undefined> => {
  const file = Bun.file(fixture.indexPath);
  return (await file.exists()) ? file.bytes() : undefined;
};

/** The invocation's owner of `token`, as CLI dispatch decides it. */
export const dispatchOwner = async (
  fixture: ParityApp,
  token: string,
  options: { readonly hostProxy?: boolean } = {},
): Promise<InvocationOwner> => {
  const context = fixture.context();
  const globals = await readConfigCliGlobals(fixture.env);
  // As in every CLI invocation, discovery (app plugins included) runs from the invocation's directory.
  const owner = await runDiscoveryOperation({ cwd: context.cwd, resolver: makeAppDiscoveryResolver() }, () =>
    resolveInvocationOwner({
      head: resolveInvocationHead([token]),
      rawArgv: [token],
      catalog: createPluginCommandCatalog({ context, globalAliasPolicy: globals.commandAliases }),
      context,
      hostProxy: options.hostProxy === true,
      precheckLeadingFlags: async () => false,
    }),
  );
  if (owner === "handled") throw new Error(`Unexpected pre-check for ${token}`);
  return owner;
};

export const dispatchVerdict = (owner: InvocationOwner): Verdict | "help" | "none" => {
  switch (owner.kind) {
    case "built-in":
      return builtIn(owner.entry.id, owner.resolution);
    case "tooling":
      return owner.refusal === undefined
        ? task(owner.route.commandId, owner.route.resolution)
        : refused(owner.refusal._tag);
    case "plugin":
      return plugin(owner.row.id, owner.resolution);
    case "plugin-unloaded":
      return refused("unavailable" in owner.row ? owner.row.unavailable._tag : "PluginLoadError");
    case "alias-disabled":
      return aliasDisabled;
    case "unknown":
      return unknown;
    case "cache-miss":
      return {
        cacheMiss: owner.route.reason,
        error:
          owner.route.reason === "rebuild-failed" ? owner.route.error._tag : "ToolingCommandUnavailableError",
      };
    case "route-failure":
      return refused(owner.failure._tag);
    case "help":
      return "help";
    case "none":
      return "none";
    default:
      return owner satisfies never;
  }
};

/** The verdict dispatch gives a token that names a command, as opposed to help or nothing. */
export const commandVerdict = async (
  fixture: ParityApp,
  token: string,
  options: { readonly hostProxy?: boolean } = {},
): Promise<Verdict> => {
  const verdict = dispatchVerdict(await dispatchOwner(fixture, token, options));
  if (verdict === "help" || verdict === "none") throw new Error(`Dispatch answered ${token} with ${verdict}`);
  return verdict;
};

export interface CliRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCodes: ReadonlyArray<number>;
}

/** Run the CLI in process, in the app, as `lando <argv>`. */
export const runLando = async (
  fixture: ParityApp,
  argv: ReadonlyArray<string>,
  hostProxy?: HostProxyLandoCall,
): Promise<CliRun> => {
  const io = createBufferedRendererIO();
  const exitCodes: number[] = [];
  await runCli({
    argv,
    rootUrl: "",
    context: { cwd: fixture.app, env: fixture.env, io, setExitCode: (code) => exitCodes.push(code) },
    ...(hostProxy === undefined ? {} : { hostProxy }),
  });
  return { stdout: io.stdout(), stderr: io.stderr(), exitCodes };
};

interface HelpEnvelope {
  readonly ok: boolean;
  readonly result?: {
    readonly target?: {
      readonly canonicalId: string;
      readonly source: string;
      readonly resolution?: HelpTokenResolution;
    };
  };
  readonly error?: { readonly _tag: string };
}

const lastJsonLine = (stdout: string): HelpEnvelope => {
  const line = stdout
    .trim()
    .split("\n")
    .findLast((entry) => entry.startsWith("{"));
  if (line === undefined) throw new Error(`Expected a JSON envelope, got: ${stdout}`);
  return JSON.parse(line);
};

/** What targeted help says the token runs, from its machine envelope. */
export const helpTargetVerdict = (run: CliRun): Verdict => {
  const envelope = lastJsonLine(run.stdout);
  if (!envelope.ok) return refused(envelope.error?._tag ?? "missing error");
  const target = envelope.result?.target;
  if (target === undefined) throw new Error(`Help printed no target: ${run.stdout}`);
  const owner = target.source === "bun-script" ? "tooling" : target.source;
  if (owner !== "built-in" && owner !== "tooling" && owner !== "plugin")
    throw new Error(`Unexpected help source ${target.source}`);
  return {
    owner,
    id: target.canonicalId,
    ...(target.resolution === undefined ? {} : { resolution: target.resolution }),
  };
};

export interface HelpRow {
  readonly canonicalId: string;
  readonly typeable: string;
  readonly extras: ReadonlyArray<string>;
  readonly source: string;
  readonly shadowedBy?: string;
}

/** Every command root help lists, each with the spellings it advertises. */
export const rootHelpRows = async (fixture: ParityApp): Promise<ReadonlyArray<HelpRow>> => {
  const run = await runLando(fixture, ["help", "--format=json"]);
  const envelope: { readonly result: { readonly all: ReadonlyArray<HelpRow> } } = JSON.parse(run.stdout);
  return envelope.result.all;
};

/** The command root help advertises `token` for, if any, as a verdict. */
export const advertisedOwner = (rows: ReadonlyArray<HelpRow>, token: string): Verdict | undefined => {
  const advertising = rows.filter(
    (row) => row.shadowedBy === undefined && (row.typeable === token || row.extras.includes(token)),
  );
  if (advertising.length > 1) throw new Error(`Help advertises ${token} for ${advertising.length} rows`);
  const row = advertising[0];
  if (row === undefined) return undefined;
  const owner = row.source === "bun-script" ? "tooling" : row.source;
  if (owner !== "built-in" && owner !== "tooling" && owner !== "plugin")
    throw new Error(`Unexpected row source ${row.source}`);
  return { owner, id: row.canonicalId };
};
