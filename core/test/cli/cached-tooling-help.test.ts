import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileToolingCommands } from "@lando/engine/cache/command-compiler";
import { writeAppCommandCacheStrict } from "@lando/engine/cache/command-index-writer";
import { LandofileShape } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";
import { resolveToolingRoute } from "../../src/cli/tooling-router.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context";
import { provenanceIn, withInternalToolingTasks } from "../provenance-support.ts";

const cli = resolve(import.meta.dirname, "../../bin/lando.ts");

const invocationEnv = (root: string, cacheRoot: string) => ({
  ...process.env,
  NO_COLOR: "1",
  LANDO_USER_CACHE_ROOT: cacheRoot,
  LANDO_USER_DATA_ROOT: join(root, "data"),
  LANDO_USER_CONF_ROOT: join(root, "conf"),
  HELP_API_TOKEN: "help-token-secret",
});

const withCachedTasks = async (run: (root: string, cacheRoot: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-cached-task-help-"));
  const cacheRoot = join(root, "cache");
  try {
    // Invalid source prevents help from silently falling back to a live planner.
    await writeFile(join(root, ".lando.yml"), "name: [invalid\n");
    const landofile = withInternalToolingTasks(
      Schema.decodeUnknownSync(LandofileShape)({
        name: "cached-tasks",
        tooling: {
          "db:wait": { cmd: "echo must-not-run", arguments: false },
          "docs:build": { cmd: "echo must-not-run", arguments: false },
          retired: { cmd: "echo must-not-run", disabled: true },
          removed: false,
          protected: { cmd: "help-token-secret", service: "help-token-secret" },
          login: {
            cmd: "echo",
            description: "Log in with password=hunter2",
            flags: {
              password: { description: "The account password." },
              query: { description: "Send token=hunter2.", default: "api_key=hunter2" },
            },
          },
          broken: { cmd: "echo", flags: { first: { alias: "q" }, second: { alias: "q" } } },
        },
      }),
      ["docs:build"],
    );
    await Effect.runPromise(
      writeAppCommandCacheStrict({
        cwd: root,
        cacheRoot,
        env: invocationEnv(root, cacheRoot),
        landofile,
        provenance: provenanceIn(landofile),
        entries: compileToolingCommands(landofile, createRedactor("secrets").redactString, {
          sourcePath: root,
          provenance: provenanceIn(landofile),
          toolingSource: (name) => ({
            path: "/authored/tasks.yml",
            locate: (path) => ({
              layer: "local",
              file: "/authored/tasks.yml",
              path: ["tooling", name, ...path.slice(2)],
            }),
          }),
        }),
      }),
    );
    await run(root, cacheRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const invoke = async (root: string, cacheRoot: string, argv: readonly string[]) => {
  const child = Bun.spawn([process.execPath, cli, ...argv], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: invocationEnv(root, cacheRoot),
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

test.each(["app:db:wait", "db:wait"])(
  "nested task machine help for %s advertises its canonical id",
  async (token) => {
    // Given
    await withCachedTasks(async (root, cacheRoot) => {
      // When
      const result = await invoke(root, cacheRoot, ["help", token, "--format=json"]);
      // Then
      expect(result.code, result.stderr).toBe(0);
      const envelope: unknown = JSON.parse(result.stdout);
      expect(envelope).toMatchObject({
        ok: true,
        result: {
          target: {
            typeable: "app:db:wait",
            extras: [],
            runs: { kind: "commands", steps: 1, targets: [{ kind: "primary" }], program: "echo" },
          },
        },
      });
      const { result: help } = Schema.decodeUnknownSync(
        Schema.Struct({ result: Schema.Struct({ target: Schema.Struct({ typeable: Schema.String }) }) }),
      )(envelope);
      expect(
        await Effect.runPromise(
          resolveToolingRoute(help.target.typeable, { cwd: root, cacheRoot }).pipe(
            Effect.provideService(CliInvocation, {
              ...processInvocationDefaults,
              cwd: root,
              env: invocationEnv(root, cacheRoot),
            }),
          ),
        ),
      ).toMatchObject({ _tag: "tooling", commandId: "app:db:wait" });
    });
  },
);

test("nested task text help uses its callable canonical id", async () => {
  // Given
  await withCachedTasks(async (root, cacheRoot) => {
    // When
    const result = await invoke(root, cacheRoot, ["help", "app:db:wait"]);
    // Then
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("\n  lando app:db:wait\n");
    expect(result.stdout).toContain("Runs `echo` in the primary service.");
  });
});

test.each([{ argv: ["help", "app:docs:build"] }, { argv: ["app:docs:build", "--help"] }])(
  "enabled internal task has direct help for $argv",
  async ({ argv }) => {
    // Given
    await withCachedTasks(async (root, cacheRoot) => {
      // When
      const result = await invoke(root, cacheRoot, [...argv, "--format=json"]);
      // Then
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: true,
        result: { target: { canonicalId: "app:docs:build", typeable: "app:docs:build" } },
      });
    });
  },
);

test("internal and disabled tasks remain absent from cached listings", async () => {
  // Given
  await withCachedTasks(async (root, cacheRoot) => {
    // When
    const result = await invoke(root, cacheRoot, ["--help", "--format=json"]);
    // Then
    expect(result.code, result.stderr).toBe(0);
    const envelope = Schema.decodeUnknownSync(
      Schema.Struct({
        result: Schema.Struct({
          sections: Schema.Struct({
            thisApp: Schema.Array(Schema.Struct({ canonicalId: Schema.String, typeable: Schema.String })),
          }),
        }),
      }),
    )(JSON.parse(result.stdout));
    expect(envelope.result.sections.thisApp).toEqual([
      expect.objectContaining({ canonicalId: "app:broken", typeable: "app:broken" }),
      expect.objectContaining({ canonicalId: "app:db:wait", typeable: "app:db:wait" }),
      expect.objectContaining({ canonicalId: "app:login", typeable: "app:login" }),
      expect.objectContaining({ canonicalId: "app:protected", typeable: "app:protected" }),
    ]);
  });
});

test.each([{ argv: ["help", "broken"] }, { argv: ["broken", "--help"] }, { argv: ["broken", "--version"] }])(
  "unavailable cached help preserves structured sources without live loading: %j",
  async ({ argv }) => {
    await withCachedTasks(async (root, cacheRoot) => {
      const result = await invoke(root, cacheRoot, [...argv, "--format=json"]);
      expect(result.code, result.stdout + result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        error: {
          _tag: "ToolingCompileError",
          source: { path: "/authored/tasks.yml", task: "broken" },
          omittedIssueCount: 0,
          issues: [
            {
              reason: "alias-collision",
              path: ["tooling", "broken", "flags", "second", "alias"],
              source: {
                layer: "local",
                file: "/authored/tasks.yml",
                path: ["tooling", "broken", "flags", "second", "alias"],
              },
              related: [
                {
                  path: ["tooling", "broken", "flags", "first", "alias"],
                  source: {
                    layer: "local",
                    file: "/authored/tasks.yml",
                    path: ["tooling", "broken", "flags", "first", "alias"],
                  },
                },
              ],
            },
          ],
        },
      });
    });
  },
);

test.each([{ format: [] }, { format: ["--format=json"] }])(
  "redacts run metadata in targeted help for $format",
  async ({ format }) => {
    await withCachedTasks(async (root, cacheRoot) => {
      const result = await invoke(root, cacheRoot, ["help", "protected", ...format]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).not.toContain("help-token-secret");
      expect(result.stdout).toContain("[redacted]");
      if (format.length > 0)
        expect(JSON.parse(result.stdout).result.target.runs).toEqual({
          kind: "commands",
          steps: 1,
          targets: [{ kind: "service", name: "[redacted]" }],
          program: "[redacted]",
        });
    });
  },
);

test.each([
  { argv: ["help", "login"] },
  { argv: ["login", "--help"] },
  { argv: ["help"] },
  { argv: ["help", "--all"] },
])("$argv masks authored secrets and reads the same with color", async ({ argv }) => {
  await withCachedTasks(async (root, cacheRoot) => {
    const plain = await invoke(root, cacheRoot, [...argv, "--color=never"]);
    const styled = await invoke(root, cacheRoot, [...argv, "--color=always"]);
    expect(plain.stdout).toContain("Log in with password=[redacted]");
    expect(plain.stdout).not.toContain("hunter2");
    expect(styled.stdout).toContain("\x1b[36m");
    // A source checkout reads its version from git, which another process can move between the runs.
    const withoutVersion = (text: string) => text.replace(/^Lando {2}\S+/u, "Lando");
    expect(withoutVersion(Bun.stripANSI(styled.stdout))).toBe(withoutVersion(plain.stdout));
  });
});

test("help for a task with a password flag shows how to pass it", async () => {
  await withCachedTasks(async (root, cacheRoot) => {
    const { stdout } = await invoke(root, cacheRoot, ["login", "--help"]);
    expect(stdout).toContain("\n  lando login [flags]\n");
    expect(stdout).toContain("\n  --password <value>  The account password. [sensitive]\n");
    expect(stdout).toContain("\n  --query <value>     Send token=[redacted]");
  });
});

test.each(["retired", "removed"])("disabled declaration %s retains typed help refusal", async (name) => {
  // Given
  await withCachedTasks(async (root, cacheRoot) => {
    // When
    const result = await invoke(root, cacheRoot, ["help", `app:${name}`, "--format=json"]);
    // Then
    expect(result.code, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { _tag: "ToolingDisabledError", tool: name },
    });
  });
});
