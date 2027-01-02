import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { approveProjectPlugins } from "@lando/engine/testing/project-plugins";
import { makeLandoPaths } from "@lando/paths";
import { Predicate, type Schema } from "effect";
import { openStdioSession } from "./stdio-session";

const cli = resolve(import.meta.dir, "../../bin/lando.ts");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** An app whose local plugin records every import of its module, and a recipe outside it. */
const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mcp-recipe-validate-")));
  roots.push(root);
  const app = join(root, "app");
  const plugin = join(app, ".lando", "plugins", "local-plugin");
  const marker = join(root, "imported");
  const manifest = { name: "@example/local-plugin", version: "1.0.0", api: 4, entry: "index.ts" };
  await Bun.write(join(app, ".lando.yml"), "name: incumbent\n");
  await Bun.write(join(plugin, "package.json"), JSON.stringify({ landoPlugin: manifest }));
  await Bun.write(
    join(plugin, "index.ts"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\nexport default {};\n`,
  );
  await Bun.write(
    join(app, ".lando", "plugins", "registry.json"),
    JSON.stringify({ [manifest.name]: { name: manifest.name, version: manifest.version, path: plugin } }),
  );
  await Bun.write(
    join(root, "small", "recipe.yml"),
    "id: small\ntitle: Small\ndescription: Fixture\nversion: 1.0.0\nconfig:\n  services:\n    web:\n      type: lando\n      image: busybox:1.37\n      command: sleep infinity\n",
  );
  return { root, app, marker, recipe: join(root, "small") };
};

const structured = (message: Schema.JsonObject): unknown => {
  const result = message.result;
  return Predicate.isObject(result) ? result.structuredContent : undefined;
};

test("validate over MCP lints in the appPath directory without loading the app's plugins", async () => {
  // Given a session in a directory outside the app the call names
  const f = await fixture();
  const env = {
    ...process.env,
    LANDO_USER_DATA_ROOT: join(f.root, "data"),
    LANDO_USER_CACHE_ROOT: join(f.root, "cache"),
    LANDO_USER_CONF_ROOT: join(f.root, "conf"),
    LANDO_PROVIDER: "podman",
    LANDO_TEST_PODMAN_SOCKET: join(f.root, "no-podman.sock"),
    PATH: "/no-such-path",
  };
  await approveProjectPlugins(f.app, makeLandoPaths({ env }));
  const session = openStdioSession({ command: [process.execPath, cli, "mcp"], cwd: f.root, env });
  await session.initialize();

  // When the call validates a recipe for the app directory
  const called = await session.request("tools/call", {
    name: "meta:recipes:validate",
    arguments: { args: { path: f.recipe }, appPath: f.app },
  });
  const { stderr } = await session.finish();

  // Then the app's Landofile is the destination, and its plugin was never imported
  expect(structured(called), stderr).toMatchObject({
    ok: true,
    result: { readiness: "conflict", lint: { result: { file: join(f.app, ".lando.yml") } } },
  });
  expect(await Bun.file(f.marker).exists()).toBe(false);
}, 60_000);
