import { describe, expect, test } from "bun:test";
import type { CommandIndexEntry } from "@lando/engine/cache/command-index";
import { normalizeToolingInput } from "@lando/landofile/tooling-input-normalize";
import { Result } from "effect";
import { type CompletionSources, completeWord } from "../../src/cli/completion/engine.ts";
import {
  type ColdPluginCommand,
  type PluginCommandInputs,
  readColdPluginCommands,
} from "../../src/cli/plugin-command-inputs.ts";

const bundled = await readColdPluginCommands({
  env: { LANDO_SYSTEM_PLUGIN_ROOT: "/nonexistent/system" },
  paths: {
    env: {},
    userConfRoot: "/nonexistent/conf",
    userDataRoot: "/nonexistent/data",
    userCacheRoot: "/nonexistent/cache",
  },
  disable: [],
});

const toolingInput = (authored: Parameters<typeof normalizeToolingInput>[1] = {}) =>
  Result.getOrThrowWith(normalizeToolingInput("fixture", authored), (error) => error);

const task = (
  id: string,
  ready: Partial<Extract<CommandIndexEntry, { _tag: "Ready" }>> = {},
): CommandIndexEntry => ({
  _tag: "Ready",
  id,
  summary: `Run ${id}`,
  sourceKind: "tooling",
  visibility: "public",
  input: toolingInput(),
  ...ready,
});

const plugin = (id: string, inputs?: Partial<PluginCommandInputs>): ColdPluginCommand => ({
  id,
  pluginName: "@example/fx",
  source: "user",
  summary: `Run ${id}`,
  descriptor: { id, summary: `Run ${id}` },
  inputs: async () => (inputs === undefined ? undefined : { flags: {}, args: {}, ...inputs }),
});

const deploy = task("app:deploy", {
  destructive: true,
  input: toolingInput({
    flags: {
      env: { alias: "e", choices: ["dev", "prod"] },
      token: { sensitive: true },
    },
    args: { target: { choices: ["blue", "green"] } },
  }),
});

const app = (
  entries: readonly CommandIndexEntry[] = [],
  more: Partial<Extract<CompletionSources["index"], { status: "fresh" }>["payload"]> = {},
): CompletionSources => ({
  plugins: bundled,
  index: { status: "fresh", payload: { services: ["web", "db"], entries, ...more } },
});
const outside: CompletionSources = { plugins: [], index: { status: "outside" } };
const unproven: CompletionSources = { plugins: [], index: { status: "unproven" } };

/** Complete `line` with the cursor at its end, or at `|`. */
const complete = async (line: string, sources: CompletionSources = app()) => {
  const words = (line.split("|", 1)[0] ?? "").split(" ").slice(1);
  const reply = await completeWord({ before: words.slice(0, -1), current: words.at(-1) ?? "" }, sources);
  return { fallback: reply.fallback, values: reply.candidates.map(({ value }) => value) };
};
const values = async (line: string, sources?: CompletionSources) => (await complete(line, sources)).values;

describe("completing a command name", () => {
  test("lists each command once by its short name, tasks and help included", async () => {
    const names = await values("lando ", app([task("app:composer")]));
    expect(names).toContain("start");
    expect(names).toContain("composer");
    expect(names).toContain("help");
    expect(names).not.toContain("app:start");
    expect(names).toEqual([...new Set(names)].toSorted());
  });

  test("a colon asks for canonical ids", async () => {
    expect(await values("lando app:sta")).toEqual(["app:start"]);
    expect(await values("lando app:comp", app([task("app:composer")]))).toEqual(["app:composer"]);
  });

  test("a whole namespace lists what is in it beside the short names that start with it", async () => {
    const applying = app([task("app:apply")]);
    const inApp = await values("lando app", applying);
    for (const name of ["app:apply", "app:start", "apply", "apps:list"]) expect(inApp).toContain(name);
    expect(await values("lando plugin")).toEqual(await values("lando plugin:"));
    expect(await values("lando ap", applying)).toContain("apply");
    expect(await values("lando ap", applying)).not.toContain("app:start");
  });

  test("a word that starts no short name leads to every colon spelling it starts", async () => {
    expect(await values("lando met")).toEqual(await values("lando meta:"));
    expect(await values("lando met")).toContain("meta:doctor");
  });

  test("completes at the cursor, whatever follows it", async () => {
    expect(await values("lando star| foo --bar")).toEqual(["start"]);
  });

  test("finds the command after Lando's own leading flags", async () => {
    expect(await values("lando --format json star")).toEqual(["start"]);
    expect(await values("lando --verbose star")).toEqual(["start"]);
  });

  test("offers no app task outside an app, and never a disabled or broken one", async () => {
    expect(await values("lando compo", outside)).not.toContain("composer");
    const identity = {
      id: "app:gone",
      summary: "Run app:gone",
      sourceKind: "tooling",
      visibility: "public",
    } as const;
    const source = { path: "/app/.lando.yml", task: "gone" };
    expect(await values("lando gon", app([{ ...identity, _tag: "Disabled", source }]))).toEqual([]);
    const diagnostic = { _tag: "ToolingError", message: "broken" };
    const broken = app([{ ...identity, _tag: "Unavailable", diagnostic }]);
    expect(await values("lando gon", broken)).toEqual([]);
    expect(await complete("lando gone af", broken)).toEqual({ fallback: "none", values: [] });
  });

  test("words of a spaced command name complete one at a time", async () => {
    expect(await values("lando scratch st")).toEqual(["start", "stop"]);
    expect(await values("lando global config de")).toEqual(["describe"]);
  });
});

describe("completing help", () => {
  test("offers commands and topics", async () => {
    expect(await values("lando help sta")).toEqual(["start"]);
    expect(await values("lando help scr")).toContain("scratch");
    expect(await values("lando help db")).toContain("db:export");
  });

  test("takes one name", async () => {
    expect(await complete("lando help start ")).toEqual({ fallback: "none", values: [] });
  });
});

describe("completing flags", () => {
  test("lists the command's own flags before Lando's, without the ones already typed", async () => {
    const flags = await values("lando db:export --");
    expect(flags.slice(0, 2)).toEqual(["--service", "--compression-level"]);
    expect(flags).toContain("--format");
    expect(await values("lando db:export --service db --format json --")).not.toContain("--service");
    expect(await values("lando db:export --service db --format json --")).not.toContain("--format");
  });

  test.each([
    ["lando --format js", ["json"]],
    ["lando --format=js", ["--format=json"]],
    ["lando start --format=js", ["--format=json"]],
    ["lando start --renderer pl", ["plain"]],
    ["lando --log-level=de", ["--log-level=debug"]],
  ])("%s completes the value of one of Lando's flags", async (line, expected) => {
    expect(await complete(line)).toEqual({ fallback: "none", values: expected });
  });

  test("offers only the formats the command prints", async () => {
    expect(await values("lando start --format nd")).toEqual(["ndjson"]);
    expect(await values("lando completion --format nd")).toEqual([]);
  });

  test("stops at a -- that ends the options", async () => {
    expect(await values("lando start -- --f")).toEqual([]);
    expect(await complete("lando exec web -- --f")).toEqual({ fallback: "files", values: [] });
  });

  test("passes a wrapper's words through to the program it wraps", async () => {
    const composer = app([task("app:composer", { wrapper: true })]);
    expect(await complete("lando composer --", composer)).toEqual({ fallback: "files", values: [] });
    expect(await complete("lando x --")).toEqual({ fallback: "files", values: [] });
  });

  test("a leading flag must be Lando's own", async () => {
    expect(await values("lando --form")).toEqual(["--format"]);
    expect(await values("lando --serv")).toEqual([]);
  });
});

describe("completing services", () => {
  test.each([
    ["lando exec we", "files", ["web"]],
    ["lando exec --service we", "none", ["web"]],
    ["lando exec -s we", "none", ["web"]],
    ["lando logs -s we", "none", ["web"]],
    ["lando logs --service=d", "none", ["--service=db"]],
    ["lando exec web -- comp", "files", []],
    ["lando exec web --serv", "none", []],
  ] as const)("%s", async (line, fallback, expected) => {
    expect(await complete(line)).toEqual({ fallback, values: [...expected] });
  });

  test("another app's command gets no service of this one", async () => {
    expect(await values("lando scratch:run --service ")).toEqual([]);
    expect(await values("lando global:logs --service ")).toEqual([]);
  });

  test("nothing is guessed when the index is not current", async () => {
    expect(await values("lando logs -s ", unproven)).toEqual([]);
  });
});

describe("completing positionals", () => {
  test("a strict command takes no word past its arguments", async () => {
    expect(await complete("lando start af")).toEqual({ fallback: "none", values: [] });
  });

  test("config commands complete keys of the document they edit", async () => {
    expect(await values("lando config get outboundP")).toEqual(["outboundProxy."]);
    expect(await values("lando app:config get services.w")).toEqual(["services.web."]);
    expect(await values("lando config get services.")).toEqual([]);
  });

  test("an unknown name may be a task only when the app's index is unproven", async () => {
    expect((await complete("lando nope af", unproven)).fallback).toBe("files");
    expect((await complete("lando nope af")).fallback).toBe("none");
  });
});

describe("completing an app task", () => {
  const sources = app([deploy]);

  test("offers its flags, with --yes when it is destructive", async () => {
    const flags = await values("lando deploy --", sources);
    expect(flags.slice(0, 3)).toEqual(["--env", "--token", "--yes"]);
    expect(await values("lando safe --", app([task("app:safe")]))).not.toContain("--yes");
  });

  test.each([
    ["lando deploy --env ", ["dev", "prod"]],
    ["lando deploy -e pr", ["prod"]],
    ["lando deploy --env=p", ["--env=prod"]],
    ["lando deploy --env dev gr", ["green"]],
  ])("%s completes its choices", async (line, expected) => {
    expect(await values(line, sources)).toEqual(expected);
  });

  test("extra words fit only a task that declares no inputs of its own", async () => {
    const sources = app([deploy, task("app:lint")]);
    expect(await complete("lando deploy blue ", sources)).toEqual({ fallback: "none", values: [] });
    expect(await complete("lando lint ", sources)).toEqual({ fallback: "files", values: [] });
  });

  test("one that takes over a built-in's short name completes with its own inputs", async () => {
    const mine = task("app:mine", {
      input: toolingInput({ flags: { "mine-only": { boolean: true } } }),
    });
    const rebound = app([mine], { aliasPolicy: { custom: { uninstall: "app:mine" } } });
    expect(await values("lando uninstall --dry")).toEqual(["--dry-run"]);
    expect(await values("lando uninstall --dry", rebound)).toEqual([]);
    expect(await values("lando uninstall --mine", rebound)).toEqual(["--mine-only"]);
    expect(await values("lando meta:uninstall --dry", rebound)).toEqual(["--dry-run"]);
  });

  test("a disabled built-in alias is offered by its id only", async () => {
    const disabled: CompletionSources = { ...app(), aliasPolicy: { excludes: ["uninstall"] } };
    expect(await values("lando uninst")).toEqual(["uninstall"]);
    expect(await values("lando uninst", disabled)).toEqual([]);
    expect(await values("lando meta:uninst", disabled)).toEqual(["meta:uninstall"]);
    expect(await values("lando uninstall --dry", disabled)).toEqual([]);
  });
});

describe("completing a plugin command", () => {
  test("one that never loaded offers its name and only the flags Lando answers for it", async () => {
    const sources = { ...app(), plugins: [...bundled, plugin("fx:dump")] };
    expect(await values("lando fx:d", sources)).toEqual(["fx:dump"]);
    expect(await values("lando fx:dump --", sources)).toEqual(["--format", "--json", "--jq", "--help"]);
    expect((await complete("lando fx:dump ", sources)).fallback).toBe("files");
  });

  test("a proven one completes what it declares", async () => {
    const inputs: Partial<PluginCommandInputs> = {
      flags: { level: { name: "level", type: "string", options: ["low", "high"] } },
      args: { mode: { type: "string", options: ["fast", "slow"] } },
    };
    const sources = { ...app(), plugins: [...bundled, plugin("fx:dump", inputs)] };
    expect((await values("lando fx:dump --", sources))[0]).toBe("--level");
    expect(await values("lando fx:dump --level h", sources)).toEqual(["high"]);
    expect(await values("lando fx:dump f", sources)).toEqual(["fast"]);
    expect(await complete("lando fx:dump fast x", sources)).toEqual({ fallback: "none", values: [] });
  });
});

test("a sensitive input is offered by name and nothing else", async () => {
  const sensitive = { sensitive: true, default: "hunter2", options: ["hunter2"] } as const;
  const sources = {
    ...app([deploy]),
    plugins: [
      plugin("fx:login", {
        flags: { key: { name: "key", type: "string", ...sensitive } },
        args: { token: { type: "string", ...sensitive } },
      }),
    ],
  };
  for (const line of [
    "lando deploy --token ",
    "lando deploy --token=",
    "lando fx:login ",
    "lando fx:login --key ",
  ])
    expect(await complete(line, sources)).toEqual({ fallback: "none", values: [] });
  for (const words of [["deploy"], ["fx:login"]])
    expect(JSON.stringify(await completeWord({ before: words, current: "--" }, sources))).not.toContain(
      "hunter2",
    );
});
