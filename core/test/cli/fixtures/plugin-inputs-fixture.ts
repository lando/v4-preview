import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { runCli } from "../../../src/cli/index.ts";
import { type ColdPluginCommand, readColdPluginCommands } from "../../../src/cli/plugin-command-inputs.ts";

type PluginSource = "system" | "user" | "app";

/** One command module body: everything between `resultSchema` and the closing brace is the caller's. */
export const commandModule = (commands: Readonly<Record<string, string>>, prelude = ""): string =>
  `import { Effect, Schema } from "effect";
${prelude}
export const commands = new Map([${Object.entries(commands)
    .map(
      ([id, fields]) => `[${JSON.stringify(id)}, async () => ({
  id: ${JSON.stringify(id)}, namespace: ${JSON.stringify(id.split(":")[0])}, bootstrap: "minimal",
  resultSchema: Schema.String, run: () => Effect.succeed("ran"),
  ${fields}
})]`,
    )
    .join(",\n")}]);`;

export const packageJson = (name: string, commands: readonly Readonly<Record<string, unknown>>[]): string =>
  JSON.stringify({
    name,
    version: "1.0.0",
    landoPlugin: { name, version: "1.0.0", api: 4, entry: "index.ts", contributes: { commands } },
  });

/** An app and isolated Lando roots holding real plugin packages. */
export const createPluginInputsFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-plugin-inputs-"));
  const app = join(root, "app");
  const cacheRoot = join(root, "cache");
  const env: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    LANDO_USER_CONF_ROOT: join(root, "conf"),
    LANDO_USER_DATA_ROOT: join(root, "data"),
    LANDO_USER_CACHE_ROOT: cacheRoot,
    LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system"),
  };
  const pluginsRoots: Readonly<Record<PluginSource, string>> = {
    system: join(root, "system", "plugins"),
    user: join(root, "data", "plugins"),
    app: join(app, ".lando", "plugins"),
  };
  await mkdir(app, { recursive: true });
  await writeFile(join(app, ".lando.yml"), "name: plugin-inputs\n");

  const writePackage = async (path: string, manifest: string, module: string) => {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), manifest);
    await writeFile(join(path, "index.ts"), module);
  };
  const registries: Record<PluginSource, Record<string, unknown>> = { system: {}, user: {}, app: {} };
  const install = async (
    source: PluginSource,
    name: string,
    commands: readonly { readonly id: string; readonly [field: string]: unknown }[],
    module: string,
  ) => {
    const path = join(pluginsRoots[source], name.replaceAll("/", "-"));
    await writePackage(
      path,
      packageJson(
        name,
        commands.map((command) => ({ summary: `Run ${command.id}.`, ...command })),
      ),
      module,
    );
    registries[source][name] = { name, version: "1.0.0", path };
    await writeFile(join(pluginsRoots[source], "registry.json"), JSON.stringify(registries[source]));
    return path;
  };

  const invoke = async (argv: readonly string[], extraEnv: Readonly<Record<string, string>> = {}) => {
    const io = createBufferedRendererIO();
    let code = 0;
    await runCli({
      argv,
      rootUrl: "",
      context: {
        cwd: app,
        env: { ...env, ...extraEnv },
        io,
        setExitCode: (next) => {
          code = next;
        },
      },
    });
    return { code, stdout: io.stdout(), stderr: io.stderr() };
  };
  const read = (options: { readonly disable?: readonly string[]; readonly outsideApp?: true } = {}) =>
    readColdPluginCommands({
      env,
      paths: {},
      disable: options.disable ?? [],
      ...(options.outsideApp === true ? {} : { appRoot: app }),
    });
  const find = async (id: string): Promise<ColdPluginCommand | undefined> =>
    (await read()).find((command) => command.id === id);
  const storedFiles = async () => {
    const directory = join(cacheRoot, "plugin-command-inputs");
    const names = await readdir(directory).catch(() => []);
    return names.filter((name) => name.endsWith(".json")).map((name) => join(directory, name));
  };
  return {
    root,
    app,
    env,
    cacheRoot,
    pluginsRoots,
    writePackage,
    install,
    invoke,
    read,
    find,
    storedFiles,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
};
