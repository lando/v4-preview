import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import * as Schema from "effect/Schema";
import { runCaptured } from "./fixtures/host-execution-process.ts";
import { removeAcceptanceRoot } from "./fixtures/opentui-acceptance-cleanup.ts";

const suppliedBinary = process.env.LANDO_TEST_COMPILED_CLI;
const readAppConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Literal(true),
      result: Schema.Struct({ app: Schema.String }),
    }),
  ),
);

function isFixtureDescendant(relativePath: string, separator: string, absolute: boolean): boolean {
  return !absolute && relativePath !== "" && relativePath.split(separator)[0] !== "..";
}

test("linked export fixture rejects Windows sibling paths and different drives", () => {
  const root = "C:\\Users\\Runner\\fork-export";
  const contains = (path: string) => {
    const relativePath = win32.relative(root, path);
    return isFixtureDescendant(relativePath, win32.sep, win32.isAbsolute(relativePath));
  };
  expect(contains("c:/users/runner/fork-export/node_modules/package")).toBe(true);
  expect(contains("C:/Users/Runner/fork-export-other/node_modules/package")).toBe(false);
  expect(contains("D:/Users/Runner/fork-export/node_modules/package")).toBe(false);
  expect(contains(root)).toBe(false);
});

describe.skipIf(suppliedBinary === undefined)("compiled CLI project isolation", () => {
  let root = "";
  let binary = "";
  let env: NodeJS.ProcessEnv = {};

  const runCli = async (project: string, args: readonly string[]) => {
    const result = await runCaptured([binary, ...args], join(root, project), env);
    expect(result.exitCode, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout;
  };

  beforeAll(async () => {
    if (suppliedBinary === undefined || suppliedBinary === "")
      throw new Error("Supply a native binary with LANDO_TEST_COMPILED_CLI");
    root = await mkdtemp(join(tmpdir(), "lando-compiled-project-isolation-"));
    binary = join(root, process.platform === "win32" ? "lando.exe" : "lando");
    env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LANDO_|BUN_|PWD$)/i.test(key))),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
    };
    await copyFile(resolve(suppliedBinary), binary);

    const yaml = join(root, "yaml");
    const author = join(root, "author");
    await mkdir(join(yaml, "nested"), { recursive: true });
    await mkdir(author);
    await writeFile(join(yaml, "package.json"), "{broken\n");
    await writeFile(join(yaml, ".lando.yml"), "name: yaml-isolation\n");
    await writeFile(join(author, "package.json"), '{"type":"module"}\n');
    await writeFile(join(author, ".env"), "LANDO_PROJECT_ISOLATION_CANARY=dotenv-absorbed\n");
    await writeFile(join(author, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    await writeFile(join(author, "preload.ts"), 'throw new Error("BUNFIG_PRELOAD_CANARY");\n');
    await writeFile(
      join(author, ".lando.ts"),
      'export default { name: process.env.LANDO_PROJECT_ISOLATION_CANARY ?? "typescript-isolation" };\n',
    );
  }, 60_000);

  afterAll(async () => {
    if (root !== "") await removeAcceptanceRoot(root);
  });

  describe.each([
    ["in the working directory", "yaml"],
    ["in an ancestor of the working directory", "yaml/nested"],
  ] as const)("with a malformed package.json %s", (_location, cwd) => {
    test("prints the version without diagnostics", async () => {
      const output = await runCli(cwd, ["--version"]);
      expect(output.trim()).toMatch(/^\d+\.\d+\.\d+\S*$/u);
    }, 60_000);

    test("reads the YAML Landofile without diagnostics", async () => {
      const output = await runCli(cwd, ["app:config", "--format=json"]);
      expect(readAppConfig(output).result.app).toBe("yaml-isolation");
    }, 60_000);
  });

  test("loads a TypeScript Landofile without applying ambient dotenv or preloads", async () => {
    await runCli("author", ["app:trust", "--format=json"]);
    const output = await runCli("author", ["app:config", "--format=json"]);
    expect(readAppConfig(output).result.app).toBe("typescript-isolation");
  }, 60_000);

  test("re-enters embedded Bun to load a linked conditional export inside a full fork", async () => {
    const app = join(root, "fork-export");
    const linked = join(root, "linked-export");
    await mkdir(join(app, "node_modules"), { recursive: true });
    await mkdir(linked);
    await writeFile(
      join(linked, "package.json"),
      '{"name":"fork-linked-export","type":"module","exports":{"import":"./entry.js"}}',
    );
    await writeFile(
      join(linked, "entry.js"),
      'export default { constraint: "<0.0.0", root: import.meta.dir };\n',
    );
    await symlink(linked, join(app, "node_modules", "fork-linked-export"), "junction");
    await writeFile(
      join(app, ".lando.ts"),
      `import { isAbsolute, relative, sep } from "node:path";
      import marker from "fork-linked-export";
      ${isFixtureDescendant.toString()}
      export default (ctx) => {
        const entryRoot = import.meta.dir;
        const sourceRoot = ${JSON.stringify(await realpath(app))};
        if (ctx.env.FORK_EXPORT_FIXTURE_PHASE === "source") {
          if (relative(sourceRoot, entryRoot) !== "") throw new Error("Unexpected source Landofile directory");
          if (relative(${JSON.stringify(await realpath(linked))}, marker.root) !== "") {
            throw new Error("Unexpected source package");
          }
          return { name: "fork-export" };
        }
        const copyPath = relative(${JSON.stringify(join(await realpath(root), "data", "scratch"))}, entryRoot);
        if (!isFixtureDescendant(copyPath, sep, isAbsolute(copyPath))) throw new Error("Unexpected managed copy");
        const packagePath = relative(entryRoot, marker.root);
        if (!isFixtureDescendant(packagePath, sep, isAbsolute(packagePath))) {
          throw new Error("Package escaped the copied root");
        }
        return { name: "fork-export", lando: marker.constraint };
      };`,
    );
    const trust = await runCaptured([binary, "app:trust", "--format=json"], app, {
      ...env,
      FORK_EXPORT_FIXTURE_PHASE: "source",
    });
    expect(trust.exitCode, trust.stderr + trust.stdout).toBe(0);
    const result = await runCaptured(
      [binary, "scratch", "--fork", "--name", "fork-export", "--detach", "--format=json"],
      app,
      { ...env, PATH: join(root, "no-external-bun") },
    );
    expect(result.exitCode, result.stderr + result.stdout).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { _tag: "LandofileVersionConstraintError", constraints: [{ range: "<0.0.0" }] },
    });
  }, 60_000);

  test.each(["source", "compiled"] as const)(
    "%s full forks do not contact a registry for a computed package miss",
    async (mode) => {
      const app = join(root, `${mode}-computed-miss`);
      await mkdir(app);
      const missing = `fixture-uninstalled-${mode}-${crypto.randomUUID()}`;
      await writeFile(
        join(app, "package.json"),
        JSON.stringify({
          name: "computed-miss",
          dependencies: { [missing]: "*" },
        }),
      );
      await writeFile(
        join(app, ".lando.ts"),
        `export default async () => {
        const specifier = [${JSON.stringify(missing)}].join("");
        const module = await import(specifier);
        return { name: module.default };
      };`,
      );
      let requests = 0;
      const registry = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          requests += 1;
          return new Response("Not found", { status: 404 });
        },
      });
      try {
        const cli =
          mode === "compiled" ? [binary] : [process.execPath, resolve(import.meta.dir, "../../bin/lando.ts")];
        const args = ["scratch", "--fork", "--name", "computed-miss", "--detach", "--format=json"];
        const isolated = {
          ...env,
          BUN_CONFIG_REGISTRY: registry.url.href,
          BUN_INSTALL_CACHE_DIR: join(root, `${mode}-empty-bun-cache`),
          NPM_CONFIG_REGISTRY: registry.url.href,
        };
        const trust = await runCaptured([...cli, "app:trust", "--format=json"], app, isolated);
        expect(trust.exitCode, trust.stderr + trust.stdout).toBe(1);
        expect(JSON.parse(trust.stdout)).toMatchObject({
          ok: false,
          error: {
            _tag: "HostApprovalRequiredError",
            message: "Lando could not prepare a verified TypeScript snapshot.",
          },
        });
        const ordinary = await runCaptured([...cli, ...args], app, isolated);
        expect(ordinary.exitCode, ordinary.stderr + ordinary.stdout).toBe(1);
        expect(JSON.parse(ordinary.stdout)).toMatchObject({
          ok: false,
          error: {
            _tag: "ScratchAppError",
            operation: "materialize",
            cause: { _tag: "HostApprovalRequiredError", items: [{ kind: "typescript", path: [] }] },
          },
        });
        const excluded = await runCaptured([...cli, ...args, "--exclude=node_modules/"], app, isolated);
        expect(excluded.exitCode, excluded.stderr + excluded.stdout).toBe(1);
        expect(JSON.parse(excluded.stdout)).toMatchObject({
          ok: false,
          error: {
            _tag: "ScratchAppError",
            operation: "materialize",
            cause: { reason: "excluded", rule: "node_modules/" },
          },
        });
        expect(requests).toBe(0);
      } finally {
        await registry.stop(true);
      }
    },
    60_000,
  );
});
