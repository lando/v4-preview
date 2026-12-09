import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AppConfigResult,
  AppConfigResultSchema,
  appConfig,
  renderAppConfigResult,
} from "@lando/core/cli/operations";
import { LandofileService } from "@lando/core/services";
import * as ConfigLayer from "@lando/engine/services/config";
import { composeServiceDispositions } from "@lando/sdk/landofile";
import { ServiceName } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Layer, Schema } from "effect";
import { testStateStoreLayer } from "../_support/landofile-layer.ts";
import { literalLandofile } from "../_support/value-contracts.ts";
import { fixtureProvenance } from "../provenance-support.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
const containerNameRemediation = composeServiceDispositions.container_name?.remediation;
if (containerNameRemediation === undefined) {
  throw new Error("container_name must declare Compose rejection remediation");
}

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const parseEnvelopeResult = <A>(stdout: string): A => {
  const envelope = JSON.parse(stdout) as { readonly ok?: boolean; readonly result?: unknown };
  expect(envelope.ok).toBe(true);
  return envelope.result as A;
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-app-config-scenario-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = async (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

describe("lando app:config", () => {
  test("returns the discovered Landofile name, recipe, and service list", async () => {
    const landofile = {
      name: "test-app-config",
      recipe: "node",
      services: {},
    };
    const compiled = literalLandofile(
      landofile,
      process.cwd(),
      fixtureProvenance({ includeSources: [{ id: "user:corp.yml", sha256: "a".repeat(64) }] }),
    );
    const layer = Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(compiled),
      }),
    );

    const result = await Effect.runPromise(
      appConfig().pipe(
        Effect.provide(Layer.merge(layer, testStateStoreLayer)),
        Effect.provide(ConfigLayer.layer),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );

    if (!("landofile" in result) || result.source !== "resolved")
      throw new Error("Expected full resolved config");
    expect(result.app).toBe("test-app-config");
    expect(result.source).toBe("resolved");
    expect(result.landofile?.name).toBe("test-app-config");
    expect(result.landofile?.recipe).toBe("node");
    expect(result.sources).toEqual([{ id: "user:corp.yml", sha256: "a".repeat(64) }]);
    const table = renderAppConfigResult(result, "table");
    expect(table).toContain("app\ttest-app-config");
    expect(table).toContain("services\t(none)");
    expect(table).toContain("recipe\tnode");
    expect(Schema.encodeSync(AppConfigResultSchema)(result)).toMatchObject({
      app: "test-app-config",
      source: "resolved",
      landofile: { name: "test-app-config", recipe: "node" },
    });
  });

  test("shows an implicit web primary as active like the runtime", async () => {
    await withTempCwd(async (dir) => {
      const previous = new Map<string, string>();
      for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith("LANDO_") && value !== undefined) {
          previous.set(key, value);
          delete process.env[key];
        }
      }
      process.env.LANDO_USER_CONF_ROOT = dir;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      process.env.LANDO_USER_CACHE_ROOT = join(dir, "cache");
      await writeFile(join(dir, "config.yml"), "hostEvents:\n  post-start:\n    - echo web\n");
      await writeFile(
        join(dir, ".lando.yml"),
        "name: implicit-web\nservices:\n  web:\n    image: nginx:alpine\n",
      );
      const landofile = {
        name: "implicit-web",
        services: { web: { image: "nginx:alpine" } },
      };
      const layer = Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.succeed(literalLandofile(landofile, dir)),
        }),
      );
      try {
        const result = await Effect.runPromise(
          appConfig({ cwd: dir }).pipe(
            Effect.provide(Layer.merge(layer, testStateStoreLayer)),
            Effect.provide(ConfigLayer.layer),
            Effect.provide(PrivateFileAccessService.layer),
          ),
        );
        if (!("hostEvents" in result)) throw new Error("Expected resolved host-event status");
        expect(result.hostEvents).toEqual([
          { event: "post-start", index: 0, step: "echo web", status: "active" },
        ]);
      } finally {
        for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
        for (const [key, value] of previous) process.env[key] = value;
      }
    });
  });

  test("shows hostEvents steps as active, skipped, or deduped", async () => {
    await withTempCwd(async (dir) => {
      const previous = new Map<string, string>();
      for (const [key, value] of Object.entries(process.env)) {
        if (key.startsWith("LANDO_") && value !== undefined) {
          previous.set(key, value);
          delete process.env[key];
        }
      }
      process.env.LANDO_USER_CONF_ROOT = dir;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      process.env.LANDO_USER_CACHE_ROOT = join(dir, "cache");
      await writeFile(
        join(dir, "config.yml"),
        [
          "hostEvents:",
          "  post-start:",
          "    - echo shared",
          "    - cmd: echo missing",
          "      service: db",
          "    - cmd: echo host",
          '      service: ":host"',
          "",
        ].join("\n"),
      );
      const landofile = {
        name: "host-status",
        primary: ServiceName.make("web"),
        services: { web: { type: "node:22" } },
        events: { "post-start": ["echo shared"] },
      };
      const layer = Layer.succeed(
        LandofileService,
        LandofileService.of({
          discover: Effect.succeed(literalLandofile(landofile, process.cwd())),
        }),
      );
      try {
        const result = await Effect.runPromise(
          appConfig().pipe(
            Effect.provide(Layer.merge(layer, testStateStoreLayer)),
            Effect.provide(ConfigLayer.layer),
            Effect.provide(PrivateFileAccessService.layer),
          ),
        );
        if (!("hostEvents" in result)) throw new Error("Expected resolved host-event status");
        expect(result.hostEvents).toEqual([
          { event: "post-start", index: 0, step: "echo shared", status: "deduped" },
          {
            event: "post-start",
            index: 1,
            step: { cmd: "echo missing", service: "db" },
            status: "skipped",
            reason: "service db is not in the plan",
          },
          { event: "post-start", index: 2, step: { cmd: "echo host", service: ":host" }, status: "active" },
        ]);
        const table = renderAppConfigResult(result, "table");
        expect(table).toContain("hostEvents.post-start[0]\tdeduped");
        expect(table).toContain("hostEvents.post-start[1]\tskipped (service db is not in the plan)");
        expect(table).toContain("hostEvents.post-start[2]\tactive");
      } finally {
        for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
        for (const [key, value] of previous) process.env[key] = value;
      }
    });
  });

  test("returns a single resolved value for get", async () => {
    const layer = Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.succeed(
          literalLandofile(
            {
              name: "test-app-config-get",
              recipe: "node",
              services: { [ServiceName.make("web")]: { type: "node" } },
            },
            process.cwd(),
          ),
        ),
      }),
    );

    const result = await Effect.runPromise(
      appConfig({ subcommand: "get", key: "services.web.type" }).pipe(
        Effect.provide(Layer.merge(layer, testStateStoreLayer)),
        Effect.provide(ConfigLayer.layer),
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );

    expect(result).toMatchObject({
      app: "test-app-config-get",
      source: "resolved",
      subcommand: "get",
      key: "services.web.type",
      value: "node",
    });
    expect(Schema.encodeSync(AppConfigResultSchema)(result)).toMatchObject({
      subcommand: "get",
      key: "services.web.type",
      value: "node",
    });
  });

  test("renders a get scalar as the selected value only", () => {
    const result: AppConfigResult = {
      source: "resolved",
      subcommand: "get",
      key: "services.web.type",
      value: "node",
    };

    expect(renderAppConfigResult(result, "table")).toBe("node");
  });

  test("renders a missing get value as an empty string", () => {
    const result: AppConfigResult = {
      source: "resolved",
      subcommand: "get",
      key: "services.web.missing",
    };

    expect(renderAppConfigResult(result, "table")).toBe("");
  });

  test("event input rejects an undeclared app config verb before app resolution", async () => {
    const { appConfigSpec } = await import("../../src/cli/command-specs/app/config/index.ts");
    const { validateEventCommandInput } = await import("../../src/cli/event-command-input.ts");
    const error = await Effect.runPromise(
      Effect.flip(
        validateEventCommandInput(appConfigSpec, {
          flags: {},
          args: { subcommand: "bogus" },
          raw: [],
        }),
      ),
    );
    expect(error).toMatchObject({
      _tag: "CommandInputValidationError",
      target: "app:config",
      field: "subcommand",
      kind: "arg",
      reason: "option",
      remediation: "subcommand takes one of: view, get, set, unset, edit, validate, describe.",
    });
  });

  test("CLI rejects a mistyped subcommand instead of succeeding as a view", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: test-app-config-typo\nrecipe: node\nservices:\n  web:\n    type: node\n",
      );
      const result = await runCli(["app:config", "bogus", "--format", "json"], dir);

      expect(result.exitCode).toBe(2);
      const envelope = JSON.parse(result.stdout) as {
        readonly ok?: boolean;
        readonly error?: { readonly message?: string };
      };
      expect(envelope.ok).toBe(false);
      expect(envelope.error?.message).toContain("subcommand");
      expect(JSON.parse(result.stdout).error).toMatchObject({
        _tag: "CommandInputValidationError",
        target: "app:config",
        field: "subcommand",
        kind: "arg",
        reason: "option",
        remediation: "subcommand takes one of: view, get, set, unset, edit, validate, describe.",
      });
    });
  });

  test("fails outside an app directory with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["app:config"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No .lando.yml or .lando.ts found");
      expect(result.stderr).toContain("lando init");
    });
  });

  test("source CLI --format json emits parseable JSON", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: test-app-config-json\nrecipe: node\nservices:\n  web:\n    type: node\n",
      );
      const result = await runCli(["app:config", "--format", "json"], dir);

      expect(result.exitCode).toBe(0);
      const parsed = parseEnvelopeResult<{
        readonly landofile?: { readonly name?: string; readonly recipe?: string };
      }>(result.stdout);
      expect(parsed.landofile?.name).toBe("test-app-config-json");
      expect(parsed.landofile?.recipe).toBe("node");
    });
  });

  test("source CLI renders a rejected Compose key through the standard plain failure formatter", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: rejected-app\nservices:\n  web:\n    image: nginx\n    container_name: fixed-web\n",
      );

      const result = await runCli(["app:config"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("code: ComposeKeyRejectedError");
      expect(result.stderr).toContain("keyPath: container_name");
      expect(result.stderr).toContain(containerNameRemediation);
      expect(result.stderr).not.toMatch(/\n\s+at\s/);
    });
  });

  test("source CLI emits a rejected Compose key through the standard JSON failure envelope", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: rejected-json-app\nservices:\n  web:\n    image: nginx\n    container_name: fixed-web\n",
      );

      const result = await runCli(["app:config", "--format", "json"], dir);
      const envelope = JSON.parse(result.stdout) as {
        readonly ok?: boolean;
        readonly error?: Readonly<Record<string, unknown>>;
      };

      expect(result.exitCode).toBe(1);
      expect(envelope.ok).toBe(false);
      expect(envelope.error).toMatchObject({
        _tag: "ComposeKeyRejectedError",
        remediation: containerNameRemediation,
      });
      expect(envelope.error?.message).toContain("container_name");
      expect(envelope.error).not.toHaveProperty("stack");
    });
  });

  test("info rejects a Compose key before provider interaction through the standard formatter", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: rejected-info\nservices:\n  web:\n    image: nginx\n    container_name: fixed-web\n",
      );

      const result = await runCli(["info"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("code: ComposeKeyRejectedError");
      expect(result.stderr).toContain("keyPath: container_name");
      expect(result.stderr).not.toMatch(/\n\s+at\s/);
    });
  });
});
