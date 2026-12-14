import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeLandoRuntime, resolveApp } from "@lando/core";
import { RuntimeProvider, RuntimeProviderRegistry, TunnelService } from "@lando/core/services";
import { TestRuntimeProvider, TestTunnelService } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { AppId, ProviderId, ServiceName, type TunnelSession, type TunnelTarget } from "@lando/sdk/schema";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer, type Scope } from "effect";
import { withEnvVar } from "../_support/temp-cwd.ts";

const serviceTarget: TunnelTarget = {
  _tag: "service",
  service: ServiceName.make("web"),
  port: 80,
  protocol: "http",
};

const withTempShareApp = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-share-skeleton-")));
  const dataRoot = join(dir, "data");
  const cacheRoot = join(dir, "cache");
  const oldDataRoot = process.env.LANDO_USER_DATA_ROOT;
  const oldCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  await writeFile(
    join(dir, ".lando.yml"),
    `name: share-skeleton\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nservices:\n  web:\n    type: node:lts\n`,
  );
  const original = process.cwd();
  process.env.LANDO_USER_DATA_ROOT = dataRoot;
  process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
  process.chdir(dir);
  try {
    return await withEnvVar("LANDO_PROVIDER", TestRuntimeProvider.id, () => run(dir));
  } finally {
    process.chdir(original);
    if (oldDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = oldDataRoot;
    if (oldCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = oldCacheRoot;
    await rm(dir, { recursive: true, force: true });
  }
};

const exists = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT") {
      return false;
    }
    throw error;
  }
};

const providerLayers = [
  Layer.succeed(RuntimeProvider, RuntimeProvider.of(TestRuntimeProvider)),
  Layer.succeed(
    RuntimeProviderRegistry,
    makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
    }),
  ),
];

const tunnelLayer = Layer.succeed(TunnelService, TunnelService.of(TestTunnelService.service));

describe("share command skeleton", () => {
  test("registers app share command specs with result schemas and share flags", async () => {
    const { shareSpec, shareListSpec, shareStopSpec } = await import(
      "../../src/cli/command-specs/app-share.ts"
    );

    const specs = [shareSpec, shareListSpec, shareStopSpec];
    expect(specs.map((spec) => spec.id)).toEqual(["app:share", "app:share:list", "app:share:stop"]);
    expect(specs[0]?.topLevelAlias).toBe(true);
    const topLevelAliasIncludes = (value: unknown, alias: string): boolean =>
      value === alias || (Array.isArray(value) && value.includes(alias));
    expect(
      topLevelAliasIncludes(specs[1]?.topLevelAlias, "share:list"),
      'app:share:list topLevelAlias must be "share:list" or include it',
    ).toBe(true);
    expect(
      topLevelAliasIncludes(specs[2]?.topLevelAlias, "share:stop"),
      'app:share:stop topLevelAlias must be "share:stop" or include it',
    ).toBe(true);
    for (const spec of specs) {
      expect(spec?.bootstrap).toBe("app");
      expect(spec?.resultSchema, `${spec?.id} must carry a resultSchema`).toBeDefined();
      expect(spec?.flags, `${spec?.id} must leave --format to the dispatcher`).not.toHaveProperty("format");
      expect(spec?.flags, `${spec?.id} must define provider selection`).toHaveProperty("provider");
    }
  });

  test("share operations fail with TunnelProviderUnavailableError when no service is installed", async () => {
    await withTempShareApp(async (dir) => {
      const operations = await import("@lando/core/cli/operations");

      const startExit = await Effect.runPromiseExit(
        Effect.scoped(
          operations.appShare({ cwd: dir, target: serviceTarget, yes: true }) as unknown as Effect.Effect<
            unknown,
            unknown,
            Scope.Scope
          >,
        ),
      );
      const listExit = await Effect.runPromiseExit(
        operations.appShareList({ cwd: dir }) as unknown as Effect.Effect<unknown, unknown, never>,
      );
      const stopExit = await Effect.runPromiseExit(
        operations.appShareStop({ cwd: dir, sessionId: "tun_1" }) as unknown as Effect.Effect<
          unknown,
          unknown,
          never
        >,
      );

      for (const exit of [startExit, listExit, stopExit]) {
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          const error = JSON.stringify(exit.cause.toJSON());
          expect(error).toContain("TunnelProviderUnavailableError");
          expect(error).toContain("plugin:add");
        }
      }
    });
  });

  test("share operations round-trip a TestTunnelService session", async () => {
    await withTempShareApp(async (dir) => {
      const operations = await import("@lando/core/cli/operations");
      const layer = makeLandoRuntime({
        bootstrap: "app",
        plugins: { policy: "bundled-only", layers: [tunnelLayer, ...providerLayers] },
      });

      const session = (await Effect.runPromise(
        operations
          .appShare({ cwd: dir, target: serviceTarget, detach: true, yes: true })
          .pipe(Effect.provide(layer), Effect.scoped),
      )) as TunnelSession;
      const paths = makeLandoPaths();
      expect(await exists(join(paths.roots.userDataRoot, "tunnels", "registry.bin"))).toBe(true);
      expect(await exists(join(paths.tunnelRunDir, `${session.id}.json`))).toBe(true);
      expect(await exists(join(paths.tunnelRunDir, `${session.id}.pid`))).toBe(true);
      const otherSession = await Effect.runPromise(
        Effect.scoped(
          TestTunnelService.service.start({ app: AppId.make("other-app"), target: serviceTarget }),
        ),
      );
      const listed = (await Effect.runPromise(
        operations.appShareList({ cwd: dir }).pipe(Effect.provide(layer)),
      )) as ReadonlyArray<TunnelSession>;
      const stopped = await Effect.runPromise(
        operations.appShareStop({ cwd: dir, sessionId: session.id }).pipe(Effect.provide(layer)),
      );
      const detached = await Effect.runPromise(TestTunnelService.observations.detachedState());

      expect(session.provider).toBe(TestTunnelService.service.id);
      expect(session.detached).toBe(true);
      expect(listed.map((entry) => entry.id)).toContain(session.id);
      expect(listed.map((entry) => entry.id)).not.toContain(otherSession.id);
      expect(stopped).toMatchObject({ sessionId: session.id });
      expect(stopped).not.toHaveProperty("status");
      expect(detached.map((entry) => entry.operation)).toEqual(expect.arrayContaining(["record", "remove"]));
      expect(await exists(join(paths.roots.userDataRoot, "tunnels", "registry.bin"))).toBe(true);
      expect(await exists(join(paths.tunnelRunDir, `${session.id}.json`))).toBe(false);
      expect(await exists(join(paths.tunnelRunDir, `${session.id}.pid`))).toBe(false);
    });
  });

  test("share stop rejects a missing session id before provider stop", async () => {
    await withTempShareApp(async (dir) => {
      const operations = await import("@lando/core/cli/operations");
      const layer = makeLandoRuntime({
        bootstrap: "app",
        plugins: { policy: "bundled-only", layers: [tunnelLayer, ...providerLayers] },
      });

      const exit = await Effect.runPromiseExit(
        operations.appShareStop({ cwd: dir, sessionId: "" }).pipe(Effect.provide(layer)),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(JSON.stringify(exit.cause.toJSON())).toContain("Expected a tunnel identifier");
      }
    });
  });

  test("App handle exposes share, shareList, and shareStop", async () => {
    await withTempShareApp(async () => {
      const result = await Effect.runPromise(
        resolveApp().pipe(
          Effect.flatMap((app) =>
            Effect.gen(function* () {
              const session = yield* app.share({ target: serviceTarget, detach: true, yes: true });
              const listed = yield* app.shareList();
              const stopped = yield* app.shareStop({ sessionId: session.id });
              return { session, listed, stopped };
            }),
          ),
          Effect.scoped,
          Effect.provide(
            makeLandoRuntime({
              bootstrap: "app",
              plugins: { policy: "bundled-only", layers: [tunnelLayer, ...providerLayers] },
            }),
          ),
        ),
      );

      expect(result.session.status).toBe("ready");
      expect(result.listed.map((entry) => entry.id)).toContain(result.session.id);
      expect(result.stopped).toMatchObject({ sessionId: result.session.id });
      expect(result.stopped).not.toHaveProperty("status");
    });
  });

  test("share list/stop three-form JSON command identity and bare share", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
    const dir = await mkdtemp(join(tmpdir(), "lando-share-cli-identity-"));
    const dataRoot = join(dir, "data");
    const cacheRoot = join(dir, "cache");

    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const env = {
      ...inheritedEnv,
      LANDO_USER_DATA_ROOT: dataRoot,
      LANDO_USER_CACHE_ROOT: cacheRoot,
    };

    const runCli = async (argv: ReadonlyArray<string>) => {
      const child = Bun.spawn({
        cmd: [process.execPath, cliEntry, ...argv],
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    const parseEnvelope = (output: string): Record<string, unknown> => {
      const line = output
        .split("\n")
        .map((entry) => entry.trim())
        .findLast((entry) => entry.startsWith("{"));
      if (line === undefined) throw new Error(`Expected a JSON command envelope, got: ${output}`);
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== "object") {
        throw new Error("Expected a JSON object envelope");
      }
      return Object.fromEntries(Object.entries(parsed));
    };

    try {
      const listForms: ReadonlyArray<ReadonlyArray<string>> = [
        ["app:share:list"],
        ["share:list"],
        ["share", "list"],
      ];
      for (const form of listForms) {
        const result = await runCli([...form, "--format", "json"]);
        expect(result.stderr).not.toContain("InvalidCliInvocationError");
        expect(result.stderr).not.toContain("Unexpected argument");
        const envelope = parseEnvelope(result.stdout);
        expect(envelope.command, `list form ${form.join(" ")} command identity`).toBe("app:share:list");
      }

      const stopForms: ReadonlyArray<ReadonlyArray<string>> = [
        ["app:share:stop", "sess"],
        ["share:stop", "sess"],
        ["share", "stop", "sess"],
        ["app:share:stop", "--session", "sess"],
        ["share:stop", "--session", "sess"],
        ["share", "stop", "--session", "sess"],
      ];
      for (const form of stopForms) {
        const result = await runCli([...form, "--format", "json"]);
        expect(result.stderr).not.toContain("InvalidCliInvocationError");
        expect(result.stderr).not.toContain("Unexpected argument");
        const envelope = parseEnvelope(result.stdout);
        expect(envelope.command, `stop form ${form.join(" ")} command identity`).toBe("app:share:stop");
        const error = envelope.error;
        expect(error, `stop form ${form.join(" ")} must parse`).toBeDefined();
        expect(
          error === null || typeof error !== "object"
            ? undefined
            : (error as { readonly _tag?: unknown })._tag,
          `stop form ${form.join(" ")} must not reject the session id as an unexpected argument`,
        ).not.toBe("InvalidCliInvocationError");
      }

      const bareShare = await runCli(["share", "--format", "json"]);
      expect(bareShare.stderr).not.toContain("InvalidCliInvocationError");
      expect(bareShare.stderr).not.toContain("Unexpected argument");
      const bareEnvelope = parseEnvelope(bareShare.stdout);
      expect(bareEnvelope.command, "bare share must resolve to app:share").toBe("app:share");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
