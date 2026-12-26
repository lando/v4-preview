import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { commandModule, createPluginInputsFixture } from "./fixtures/plugin-inputs-fixture.ts";
import { SOURCE_CLI_DEADLINE_MS, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

let f: Awaited<ReturnType<typeof createPluginInputsFixture>>;
beforeEach(async () => {
  f = await createPluginInputsFixture();
});
afterEach(() => f.cleanup());

const module = commandModule({
  "fx:dump": `args: { file: { type: "string", stdio: "stdout" } },`,
  "fx:note": `args: { text: { type: "string" } },`,
  "fx:run": `strict: false, args: { command: { type: "string", multiple: true } },`,
});
const install = () =>
  f.install(
    "user",
    "@example/fx",
    [
      { id: "fx:dump", topLevelAlias: "fxdump" },
      { id: "fx:note", topLevelAlias: "fxnote" },
      { id: "fx:run" },
    ],
    module,
  );
const load = async () => {
  for (const id of ["fx:dump", "fx:note", "fx:run"]) expect((await f.invoke([id, "--help"])).code).toBe(0);
};
/** A bad Lando flag before the command name fails before anything resolves the command. */
const failBefore = (...command: readonly string[]) =>
  f.invoke(["--format=json", "--log-level=bogus", ...command]);
const expectEnvelope = (
  result: { readonly stdout: string; readonly stderr: string },
  stream: "stdout" | "stderr",
) => {
  expect(JSON.parse(result[stream])).toMatchObject({ ok: false, error: { _tag: "LogLevelSelectionError" } });
  expect(result[stream === "stdout" ? "stderr" : "stdout"]).toBe("");
};

test.each([
  ["a declared stdout payload", ["fx:dump", "-"], "stderr"],
  ["a declared stdout payload by alias", ["fxdump", "-"], "stderr"],
  ["a declared payload not requested", ["fx:dump", "file"], "stdout"],
  ["a dash that is plain text", ["fx:note", "-"], "stdout"],
  ["a dash that is plain text, by alias", ["fxnote", "-"], "stdout"],
] as const)("known declaration: %s sends the envelope to its stream", async (_name, command, stream) => {
  await install();
  await load();
  expectEnvelope(await failBefore(...command), stream);
});

test("a never-loaded declaration keeps the dash guess and does not load the plugin", async () => {
  const path = await install();
  const marker = join(f.root, "imported");
  await appendFile(
    join(path, "index.ts"),
    `\nimport { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "");`,
  );
  expectEnvelope(await failBefore("fx:note", "-"), "stderr");
  expectEnvelope(await failBefore("fx:note", "text"), "stdout");
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("a stale or unreadable record is unknown, not a stale answer", async () => {
  const path = await install();
  await load();
  const [stored = ""] = await f.storedFiles();
  await writeFile(stored, "{");
  expectEnvelope(await failBefore("fx:note", "-"), "stderr");
  await load();
  expectEnvelope(await failBefore("fx:note", "-"), "stdout");
  await appendFile(join(path, "index.ts"), "\n// edited\n");
  expectEnvelope(await failBefore("fx:note", "-"), "stderr");
});

test("the plugin that selection picks answers, not the bundled command it overrides", async () => {
  await f.install(
    "user",
    "@lando/sql",
    [{ id: "db:export" }],
    commandModule({ "db:export": `args: { file: { type: "string" } },` }),
  );
  await f.invoke(["db:export", "--help"]);
  expectEnvelope(await failBefore("db:export", "-"), "stdout");
});

test("a pass-through command keeps its own output flags out of the envelope choice", async () => {
  await install();
  const argv = ["--log-level=bogus", "fx:run", "tool", "--format=json"];
  expect((await f.invoke(argv)).stdout).toContain('"_tag"');
  await load();
  const known = await f.invoke(argv);
  expect(known.stdout).toBe("");
  expect(known.stderr).toContain("bogus");
});

test(
  "a command that stops loading is routed by what its unchanged files declared",
  async () => {
    const broken = join(f.root, "broken");
    await f.install(
      "user",
      "@example/fx",
      [{ id: "fx:note" }],
      `import { existsSync } from "node:fs";\nif (existsSync(${JSON.stringify(broken)})) throw new Error("no");\n${commandModule({ "fx:note": `args: { text: { type: "string" } },` })}`,
    );
    const lando = (args: readonly string[]) =>
      runSource({ root: f.app, env: f.env, deadlineMs: SOURCE_CLI_DEADLINE_MS }, args);
    expect((await lando(["fx:note", "--help"])).exitCode).toBe(0);
    await writeFile(broken, "");
    const failed = await lando(["fx:note", "-", "--format=json"]);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, error: { _tag: "PluginLoadError" } });
  },
  sourceCliTestTimeout(2),
);
