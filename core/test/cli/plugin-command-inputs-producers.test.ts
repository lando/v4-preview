import { afterEach, beforeEach, expect, test } from "bun:test";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createGitRepository } from "../_support/git-repository.ts";
import { commandModule, createPluginInputsFixture, packageJson } from "./fixtures/plugin-inputs-fixture.ts";
import { SOURCE_CLI_DEADLINE_MS, runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

let f: Awaited<ReturnType<typeof createPluginInputsFixture>>;
beforeEach(async () => {
  f = await createPluginInputsFixture();
});
afterEach(() => f.cleanup());

const name = "@example/fx";
const manifest = packageJson(name, [
  { id: "fx:one", summary: "One." },
  { id: "fx:two", summary: "Two." },
]);
const working = commandModule({ "fx:one": `args: { file: { type: "string" } },`, "fx:two": "" });
const lando = (args: readonly string[], deadlineMs = SOURCE_CLI_DEADLINE_MS) =>
  runSource({ root: f.app, env: f.env, deadlineMs }, args);

test(
  "plugin:link records the commands, prints nothing extra, and plugin:unlink deletes the record",
  async () => {
    const checkout = join(f.root, "checkout");
    await f.writePackage(checkout, manifest, `console.log("noise");\n${working}`);
    const linked = await lando(["meta:plugin:link", checkout, "--format=json"]);
    expect({ code: linked.exitCode, stderr: linked.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(linked.stdout)).toMatchObject({ ok: true, result: { pluginName: name } });
    expect(await (await f.find("fx:one"))?.inputs()).toMatchObject({ args: { file: { type: "string" } } });
    expect(await (await f.find("fx:two"))?.inputs()).toMatchObject({ args: {} });
    expect(await f.storedFiles()).toHaveLength(1);

    expect((await lando(["meta:plugin:unlink", name])).exitCode).toBe(0);
    expect(await f.storedFiles()).toEqual([]);
  },
  sourceCliTestTimeout(2),
);

test.each([
  ["throws", `throw new Error("broken");`],
  ["never finishes loading", "await new Promise(() => {});"],
  ["blocks its thread", "while (true) {}"],
  ["exits the process", "process.exit(7);"],
  ["keeps a timer open", "setInterval(() => {}, 1000);"],
])(
  "plugin:link succeeds with the same result when the plugin %s",
  async (_name, prelude) => {
    const checkout = join(f.root, "checkout");
    await f.writePackage(checkout, manifest, `${prelude}\n${working}`);
    // A plugin that never lets go holds the command until Lando gives up on it.
    const linked = await lando(["meta:plugin:link", checkout, "--format=json"], 2 * SOURCE_CLI_DEADLINE_MS);
    expect({ code: linked.exitCode, stderr: linked.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(linked.stdout)).toMatchObject({
      ok: true,
      result: { pluginName: name, linkedPath: checkout },
    });
    expect(await f.storedFiles()).toHaveLength(prelude.startsWith("setInterval") ? 1 : 0);
  },
  sourceCliTestTimeout(2),
);

test(
  "plugin:link runs no code of a plugin the global config disables",
  async () => {
    const checkout = join(f.root, "checkout");
    const loaded = join(f.root, "loaded");
    await f.writePackage(
      checkout,
      manifest,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(loaded)}, "");\n${working}`,
    );
    await mkdir(join(f.root, "conf"), { recursive: true });
    await writeFile(join(f.root, "conf", "config.yml"), `disablePlugins: ["${name}"]\n`);
    expect((await lando(["meta:plugin:link", checkout])).exitCode).toBe(0);
    await expect(access(loaded)).rejects.toThrow();
    expect(await f.storedFiles()).toEqual([]);
  },
  sourceCliTestTimeout(1),
);

test(
  "one command that never loads does not lose the others",
  async () => {
    const checkout = join(f.root, "checkout");
    await f.writePackage(
      checkout,
      manifest,
      `${working}\ncommands.set("fx:two", () => new Promise(() => {}));`,
    );
    expect((await lando(["meta:plugin:link", checkout])).exitCode).toBe(0);
    expect(await (await f.find("fx:one"))?.inputs()).toBeDefined();
    expect(await (await f.find("fx:two"))?.inputs()).toBeUndefined();
  },
  sourceCliTestTimeout(1),
);

test(
  "plugin:add records the commands and plugin:remove deletes the record",
  async () => {
    const repo = await createGitRepository(f.root, "fx.git", [
      { kind: "commit", message: "Initial", files: { "package.json": manifest, "index.ts": working } },
    ]);
    const added = await lando([
      "plugin:add",
      `git+${pathToFileURL(repo.bare).href}`,
      "--trust",
      "--format=json",
    ]);
    expect(JSON.parse(added.stdout)).toMatchObject({ ok: true, result: { pluginName: name } });
    expect(added.exitCode).toBe(0);
    expect(await (await f.find("fx:one"))?.inputs()).toMatchObject({ args: { file: { type: "string" } } });
    const [stored = ""] = await f.storedFiles();
    expect(await readFile(stored, "utf8")).toContain("fx:two");

    expect((await lando(["plugin:remove", name, "--yes"])).exitCode).toBe(0);
    expect(await f.storedFiles()).toEqual([]);
  },
  sourceCliTestTimeout(2),
);
