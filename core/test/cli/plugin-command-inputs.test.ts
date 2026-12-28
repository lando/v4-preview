import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { holdExclusiveLandoUse } from "@lando/state-store/in-use-lock";
import { Effect } from "effect";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../../src/cli/generated/bundled-command-descriptors.ts";
import { commandModule, createPluginInputsFixture } from "./fixtures/plugin-inputs-fixture.ts";

let f: Awaited<ReturnType<typeof createPluginInputsFixture>>;
beforeEach(async () => {
  f = await createPluginInputsFixture();
});
afterEach(() => f.cleanup());

const dump = commandModule({
  "fx:dump": `
    flags: { level: { type: "number", description: "Level.", parse: (raw) => Number(raw) } },
    args: { file: { type: "string", required: true, stdio: "stdout", complete: () => ["x"] } },
    streamingMode: "live",`,
});

const onlyStoredFile = async () => {
  const [file, ...others] = await f.storedFiles();
  if (file === undefined || others.length > 0) throw new Error("expected exactly one stored file");
  return file;
};

describe("recording what a plugin command accepts", () => {
  test("dispatch stores it for cold readers", async () => {
    await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
    expect(await (await f.find("fx:dump"))?.inputs()).toBeUndefined();
    expect((await f.invoke(["fx:dump", "out.txt"])).code).toBe(0);
    expect(await (await f.find("fx:dump"))?.inputs()).toEqual({
      flags: { level: { type: "number", description: "Level.", parse: true } },
      args: { file: { type: "string", required: true, stdio: "stdout" } },
      streamingMode: "live",
    });
  });

  test("help works during uninstall without warming the plugin input cache", async () => {
    await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
    const root = f.env.LANDO_USER_DATA_ROOT;
    if (root === undefined) throw new Error("fixture has no data root");
    await Effect.runPromise(
      Effect.scoped(
        holdExclusiveLandoUse(root).pipe(
          Effect.andThen(
            Effect.promise(async () => {
              expect((await f.invoke(["fx:dump", "--help"])).code).toBe(0);
              const result = await f.invoke(["fx:dump", "out.txt", "--format=json"]);
              expect(result.code).not.toBe(0);
              expect(JSON.parse(result.stdout).error).toMatchObject({
                _tag: "LandoInUseError",
                reason: "uninstall-running",
              });
              expect(await f.storedFiles()).toEqual([]);
            }),
          ),
        ),
      ),
    );
  });

  test("keeps a pass-through tail declaration", async () => {
    await f.install(
      "app",
      "@example/fx",
      [{ id: "fx:run" }],
      commandModule({ "fx:run": `strict: false, args: { command: { type: "string", multiple: true } },` }),
    );
    expect((await f.invoke(["fx:run", "command"])).code).toBe(0);
    expect(await (await f.find("fx:run"))?.inputs()).toMatchObject({
      strict: false,
      args: { command: { type: "string", multiple: true } },
    });
  });

  test("never writes a default to disk, marked sensitive or not", async () => {
    await f.install(
      "user",
      "@example/fx",
      [{ id: "fx:login" }],
      commandModule({
        "fx:login": `flags: { key: { type: "string", required: true, default: "hunter2-key" } }, args: { token: { type: "string", sensitive: true, default: "hunter2-hunter2" } },`,
      }),
    );
    expect((await f.invoke(["fx:login", "--key", "example", "token"])).code).toBe(0);
    expect(await (await f.find("fx:login"))?.inputs()).toEqual({
      flags: { key: { type: "string" } },
      args: { token: { type: "string", sensitive: true } },
    });
    expect(await readFile(await onlyStoredFile(), "utf8")).not.toContain("hunter2");
  });

  test("adds commands of one package to one file and skips a write that changes nothing", async () => {
    await f.install(
      "user",
      "@example/fx",
      [{ id: "fx:one" }, { id: "fx:two" }],
      commandModule({ "fx:one": "", "fx:two": "" }),
    );
    expect((await f.invoke(["fx:one"])).code).toBe(0);
    expect((await f.invoke(["fx:two"])).code).toBe(0);
    expect(await (await f.find("fx:one"))?.inputs()).toBeDefined();
    expect(await (await f.find("fx:two"))?.inputs()).toBeDefined();
    const before = await stat(await onlyStoredFile(), { bigint: true });
    expect((await f.invoke(["fx:one"])).code).toBe(0);
    const after = await stat(await onlyStoredFile(), { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
  });

  test("an edited plugin reads as unknown until its next load", async () => {
    const path = await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
    expect((await f.invoke(["fx:dump", "out.txt"])).code).toBe(0);
    await writeFile(
      join(path, "index.ts"),
      commandModule({ "fx:dump": `flags: { fresh: { type: "boolean" } },` }),
    );
    expect(await (await f.find("fx:dump"))?.inputs()).toBeUndefined();
    expect((await f.invoke(["fx:dump"])).code).toBe(0);
    expect(Object.keys((await (await f.find("fx:dump"))?.inputs())?.flags ?? {})).toContain("fresh");
  });

  test("a command that fails to load stores nothing", async () => {
    await f.install(
      "user",
      "@example/fx",
      [{ id: "fx:bad" }],
      commandModule({ "fx:bad": `flags: { json: { type: "option" } },` }),
    );
    expect((await f.invoke(["fx:bad"])).code).toBe(1);
    expect(await f.storedFiles()).toEqual([]);
  });

  test("an unwritable store changes neither output nor exit code", async () => {
    await f.install("user", "@example/fx", [{ id: "fx:one" }], commandModule({ "fx:one": "" }));
    await mkdir(f.cacheRoot, { recursive: true });
    await writeFile(join(f.cacheRoot, "plugin-command-inputs"), "");
    const { code, stdout, stderr } = await f.invoke(["fx:one", "--format=json"]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({ ok: true, result: "ran" });
  });
});

describe("a value the command's own parser refuses", () => {
  const refusing = (thrown: string, more = "") =>
    commandModule({
      "fx:pick": `flags: { level: { type: "string", ${more} parse: (raw) => { throw ${thrown}; } } },`,
    });

  test.each([
    [
      "shows the parser's message",
      refusing(`new RangeError("--level must be 1 to 9, not " + raw)`),
      ": --level must be 1 to 9, not s3cret-level.",
    ],
    ["does not double a final period", refusing(`new Error("Too high.")`), ": Too high."],
    ["keeps a sensitive value out", refusing("new Error(raw)", "sensitive: true,"), "."],
    ["ignores an empty message", refusing("new Error()"), "."],
    ["ignores a thrown value that is not an error", refusing("{ raw }"), "."],
  ])("%s", async (_name, module, ending) => {
    await f.install("user", "@example/fx", [{ id: "fx:pick" }], module);
    const { code, stdout } = await f.invoke(["fx:pick", "--level", "s3cret-level", "--format=json"]);
    expect(code).toBe(2);
    expect(JSON.parse(stdout).error).toMatchObject({
      _tag: "CommandInputValidationError",
      reason: "parse",
      message: `flag level for fx:pick could not be parsed${ending}`,
    });
  });
});

describe("reading plugin commands cold", () => {
  test("lists bundled commands with their generated inputs", async () => {
    const commands = await f.read({ outsideApp: true });
    expect(commands.map(({ id }) => id).sort()).toEqual(
      BUNDLED_COMMAND_DESCRIPTORS.map(({ id }) => id).sort(),
    );
    expect(await commands.find(({ id }) => id === "db:export")?.inputs()).toMatchObject({
      args: { file: { stdio: "stdout" } },
      streamingMode: "live",
    });
  });

  test("a user plugin that overrides a bundled one supplies its own commands and inputs", async () => {
    await f.install(
      "user",
      "@lando/sql",
      [{ id: "db:export", summary: "Mine." }],
      commandModule({ "db:export": `args: { target: { type: "string" } },` }),
    );
    const command = await f.find("db:export");
    expect(command).toMatchObject({ source: "user", pluginName: "@lando/sql", summary: "Mine." });
    expect(await f.find("db:import")).toBeUndefined();
    expect(await command?.inputs()).toBeUndefined();
    expect((await f.invoke(["db:export", "target"])).code).toBe(0);
    expect((await (await f.find("db:export"))?.inputs())?.args).toEqual({ target: { type: "string" } });
  });

  test("drops plugin ids that are built-in ids or aliases without dropping sibling commands", async () => {
    await f.install(
      "user",
      "@example/fx",
      [{ id: "app:start" }, { id: "share:list" }, { id: "fx:one" }],
      commandModule({ "app:start": "", "share:list": "", "fx:one": "" }),
    );
    const commands = (await f.read()).filter(({ pluginName }) => pluginName === "@example/fx");
    expect(commands.map(({ id }) => id)).toEqual(["fx:one"]);
  });

  test("the first plugin to claim an id keeps it, as in dispatch", async () => {
    for (const [source, name] of [
      ["system", "first"],
      ["user", "second"],
    ] as const)
      await f.install(
        source,
        `@example/${name}`,
        [{ id: "fx:same", summary: `From ${name}.` }],
        commandModule({ "fx:same": "" }),
      );
    const winner = await f.find("fx:same");
    expect(winner).toMatchObject({ pluginName: "@example/first", summary: "From first." });
    expect((await f.invoke(["fx:same", "--help"])).stdout).toStartWith("From first.");
  });

  test("a disabled plugin loses its commands and uncovers the next owner", async () => {
    await f.install("system", "@example/first", [{ id: "fx:same" }], commandModule({ "fx:same": "" }));
    await f.install("user", "@example/second", [{ id: "fx:same" }], commandModule({ "fx:same": "" }));
    const commands = await f.read({ disable: ["@example/first", "@lando/sql"] });
    expect(commands.find(({ id }) => id === "fx:same")?.pluginName).toBe("@example/second");
    expect(commands.some(({ id }) => id === "db:export")).toBe(false);
  });

  test("app plugins count only inside their app", async () => {
    await f.install("app", "@example/fx", [{ id: "fx:one" }], commandModule({ "fx:one": "" }));
    expect((await f.find("fx:one"))?.source).toBe("app");
    expect((await f.read({ outsideApp: true })).some(({ id }) => id === "fx:one")).toBe(false);
  });

  test("a broken package or registry loses only its own commands", async () => {
    await f.install("user", "@example/good", [{ id: "good:run" }], commandModule({ "good:run": "" }));
    await f.install("app", "@example/also", [{ id: "also:run" }], commandModule({ "also:run": "" }));
    const bad = await f.install(
      "user",
      "@example/bad",
      [{ id: "bad:run" }],
      commandModule({ "bad:run": "" }),
    );
    const ids = async () => (await f.read()).filter(({ source }) => source !== "bundled").map(({ id }) => id);
    expect(await ids()).toEqual(["good:run", "bad:run", "also:run"]);
    await writeFile(join(bad, "package.json"), "{");
    expect(await ids()).toEqual(["good:run", "also:run"]);
    await writeFile(join(f.pluginsRoots.user, "registry.json"), "[]");
    expect(await ids()).toEqual(["also:run"]);
  });

  test.each([
    ["truncated", () => '{"version":1,"data":{'],
    ["older", (text: string) => text.replace(/"version":\s*2/u, '"version":1')],
    ["newer", (text: string) => text.replace(/"version":\s*2/u, '"version":3')],
    [
      "from another Lando",
      (text: string) => text.replace(/"landoVersion":\s*"[^"]*"/u, '"landoVersion":"0.0.1"'),
    ],
    ["with a malformed flag", (text: string) => text.replace(/"type":\s*"number"/u, '"type":7')],
  ])("a %s stored file reads as unknown and the next load replaces it", async (_name, damage) => {
    await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
    expect((await f.invoke(["fx:dump", "out.txt"])).code).toBe(0);
    const file = await onlyStoredFile();
    const text = await readFile(file, "utf8");
    const damaged = damage(text);
    expect(damaged).not.toBe(text);
    await writeFile(file, damaged);
    expect(await (await f.find("fx:dump"))?.inputs()).toBeUndefined();
    expect((await f.invoke(["fx:dump", "out.txt"])).code).toBe(0);
    expect(await (await f.find("fx:dump"))?.inputs()).toBeDefined();
  });

  test("reads without importing the plugin, Effect, or an SDK runtime module", async () => {
    const path = await f.install("user", "@example/fx", [{ id: "fx:dump" }], dump);
    expect((await f.invoke(["fx:dump", "out.txt"])).code).toBe(0);
    const marker = join(f.root, "imported");
    await appendFile(
      join(path, "index.ts"),
      `\nimport { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`,
    );
    const module = resolve(import.meta.dirname, "../../src/cli/plugin-command-inputs.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const seen = [];
Bun.plugin({ name: "record", setup(build) {
  build.onResolve({ filter: /^(effect|@lando\\/sdk)(\\/|$)/ }, ({ path }) => { seen.push(path); return undefined; });
} });
const { readColdPluginCommands } = await import(${JSON.stringify(module)});
const commands = await readColdPluginCommands({ env: process.env, paths: {}, disable: [] });
await commands.find(({ id }) => id === "fx:dump").inputs();
console.log(JSON.stringify(seen));`,
      ],
      { cwd: f.root, env: f.env, stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect([...new Set(JSON.parse(stdout))].sort()).toEqual(["@lando/sdk/digest", "@lando/sdk/yaml"]);
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});
