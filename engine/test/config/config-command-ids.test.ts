import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGlobalConfigSources } from "@lando/paths/config-sources";
import { Effect } from "effect";
import { configCommandIds } from "../../src/config/config-command-ids.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-config-command-ids-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const installUserPlugin = async (userDataRoot: string, commandId: string) => {
  const plugins = join(userDataRoot, "plugins");
  const path = join(plugins, "release");
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, "package.json"),
    JSON.stringify({
      landoPlugin: {
        name: "@example/release",
        api: 4,
        version: "1.0.0",
        entry: "index.ts",
        contributes: { commands: [{ id: commandId, summary: "Release." }] },
      },
    }),
  );
  await writeFile(
    join(plugins, "registry.json"),
    JSON.stringify({ release: { name: "@example/release", version: "1.0.0", path } }),
  );
};

test("an alias target owned only by an installed plugin is known to authoring, even with notify disabled", async () => {
  // Given a global alias to a user-installed plugin command, with the notify plugin disabled.
  const env = { LANDO_USER_CONF_ROOT: join(root, "conf"), LANDO_USER_DATA_ROOT: join(root, "data") };
  await mkdir(env.LANDO_USER_CONF_ROOT, { recursive: true });
  await writeFile(
    join(env.LANDO_USER_CONF_ROOT, "config.yml"),
    "commandAliases:\n  custom:\n    ship: release:run\n",
  );
  await installUserPlugin(env.LANDO_USER_DATA_ROOT, "release:run");
  const inputs = {
    env,
    sources: { user: true, env: true },
    commandIds: ["meta:version"],
    commandPlugins: { manifests: [], user: true, disable: ["@lando/notify-lando"] },
  };
  const stack = readGlobalConfigSources(inputs);

  // When authoring and runtime decoders ask for the ids config may name
  const [authoring, runtime] = await Effect.runPromise(
    Effect.all([configCommandIds(stack, inputs, "error"), configCommandIds(stack, inputs, "warn")]),
  );

  // Then authoring sees the plugin's id while notify validation stays off, and runtime scans nothing.
  expect(authoring.aliasTargetIds?.has("release:run")).toBe(true);
  expect(authoring.commandIds).toBeUndefined();
  expect(runtime).toEqual({});
});
