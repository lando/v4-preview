import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  BunSelfReentryError,
  CommandInputValidationError,
  DownloadFetchError,
  FileIoError,
  InteractionCancelledError,
  PluginPackageOperationError,
  PluginTrustRequiredError,
  ProcessExecError,
} from "@lando/sdk/errors";
import {
  ConfigService,
  EventService,
  InteractionService,
  type LandoEvent,
  PluginTrustStore,
  ProcessRunner,
} from "@lando/sdk/services";
import type { NpmPackument, NpmRegistryTransport } from "@lando/source-acquisition";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Effect, type Exit, Fiber, Layer, Queue, Redacted, Stream } from "effect";
import { pluginAddSpec } from "../../src/cli/command-specs/meta-plugin.ts";
import { pluginAdd } from "../../src/cli/commands/plugin-add.ts";
import { redactPluginPackageError } from "../../src/cli/commands/plugin-package-error.ts";
import { PromptDelivery } from "../../src/cli/prompt-delivery.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { defaultNpmRegistryClient } from "../../src/recipes/npm-registry-client.ts";
import { loadNpmRegistryConfig } from "../../src/recipes/npm-registry-config";
import { processRunnerFor } from "../_support/process-runner.ts";

let userDataRoot: string;
let pluginsRoot: string;

const fakeConfigService = (dataRoot: string) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      get: <K extends string>(key: K) =>
        Effect.succeed(key === "userDataRoot" ? (dataRoot as never) : (undefined as never)),
      getEffective: () => Effect.succeed({} as never),
      load: Effect.succeed({} as never),
    } as never),
  );

const pluginAddLayer = (
  dataRoot: string,
  trustStore = makePluginTrustStore(join(dataRoot, "plugin-trust.yml")),
) =>
  Layer.mergeAll(
    fakeConfigService(dataRoot),
    Layer.succeed(PluginTrustStore, trustStore),
    Layer.succeed(
      ProcessRunner,
      processRunnerFor(() => Effect.succeed({ exitCode: 0 })),
    ),
    makeTestStateStore().layer,
  );

const promptInteractionLayer = (handlers: {
  readonly confirm?: (spec: {
    readonly message: string;
  }) => Effect.Effect<boolean, InteractionCancelledError>;
  readonly select?: (spec: {
    readonly message: string;
  }) => Effect.Effect<string | number | boolean, InteractionCancelledError>;
}) =>
  Layer.succeed(
    InteractionService,
    InteractionService.of({
      ...makeInteractionService(),
      isInteractive: Effect.succeed(true),
      confirm: (spec) =>
        handlers.confirm !== undefined ? handlers.confirm(spec) : Effect.die("unexpected confirm"),
      select: (<A extends string | number | boolean>(spec: { readonly message: string }) =>
        handlers.select !== undefined
          ? (handlers.select(spec) as Effect.Effect<A, InteractionCancelledError>)
          : Effect.die("unexpected select")) as typeof InteractionService.Service.select,
    }),
  );

const recordingEventLayer = (events: LandoEvent[]) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event: LandoEvent) => Effect.sync(() => events.push(event)),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.unbounded<LandoEvent>(),
      waitFor: () => Effect.fail(new Error("not implemented")),
      waitForAny: () => Effect.fail(new Error("not implemented")),
      query: () => Effect.succeed([]),
    } as never),
  );

const makeNpmTarball = async (
  files: Readonly<Record<string, string>>,
  prepare?: (packageDir: string) => Promise<void>,
): Promise<Uint8Array> => {
  const stage = await mkdtemp(join(tmpdir(), "lando-plugin-add-tar-"));
  const pkg = join(stage, "package");
  const out = join(stage, "archive.tgz");
  try {
    await mkdir(pkg, { recursive: true });
    for (const [rel, fileContent] of Object.entries(files)) {
      const target = join(pkg, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, fileContent);
    }
    await prepare?.(pkg);
    const proc = Bun.spawn({
      cmd: ["tar", "-czf", out, "-C", stage, "package"],
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) throw new Error(`tar failed: ${stderr}`);
    return new Uint8Array(await Bun.file(out).arrayBuffer());
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
};

const sha512Sri = (bytes: Uint8Array): string =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const packumentFor = (packageName: string, bytes: Uint8Array, version = "1.2.3"): NpmPackument => ({
  "dist-tags": { latest: version },
  versions: {
    [version]: {
      dist: {
        tarball: `https://registry.example/${packageName}/-/${packageName.split("/").pop()}-${version}.tgz`,
        integrity: sha512Sri(bytes),
      },
    },
  },
});

const pluginPackageJson = (name: string, version: string, scripts?: Readonly<Record<string, string>>) =>
  JSON.stringify({
    name,
    version,
    scripts,
    landoPlugin: {
      name,
      version,
      api: 4,
      entry: "index.js",
    },
  });

const clientFor = (
  packument: NpmPackument | undefined,
  tarball?: Uint8Array,
  calls?: Array<string>,
  tarballCalls?: Array<string>,
  tarballError?: unknown,
): NpmRegistryTransport => ({
  registryFor: () => "https://registry.example/",
  packument: async (name) => {
    calls?.push(name);
    return packument;
  },
  tarball: async (input) => {
    if (tarballError !== undefined) throw tarballError;
    tarballCalls?.push(input.dist.tarball);
    if (tarball === undefined) throw new Error("missing tarball fixture");
    return tarball;
  },
});

const sourceFixture = async (name: string, version: string, files?: Readonly<Record<string, string>>) => {
  const bytes = await makeNpmTarball(
    files ?? {
      "package.json": pluginPackageJson(name, version),
      "index.js": "export {};\n",
    },
  );
  return { npmRegistry: clientFor(packumentFor(name, bytes, version), bytes) };
};

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  userDataRoot = await mkdtemp(join(tmpdir(), "lando-plugin-add-"));
  pluginsRoot = join(userDataRoot, "plugins");
});

afterEach(async () => {
  if (userDataRoot !== undefined) await rm(userDataRoot, { recursive: true, force: true });
});

test("required template package refuses saved trust in noninteractive mode", async () => {
  const spec = "@fixture/template-required";
  const source = await sourceFixture(spec, "1.2.3");
  const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
  await Effect.runPromise(persistentStore.trustPlugin(spec));
  const exit = await Effect.runPromiseExit(
    pluginAdd({ ...source, spec, requiredPackage: spec, trust: true, nonInteractive: true }).pipe(
      Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
    ),
  );
  expect(failureError(exit)).toMatchObject({ _tag: "PluginTrustRequiredError" });
  expect(await exists(join(pluginsRoot, spec, "1.2.3"))).toBe(false);
  expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
  expect(await Effect.runPromise(persistentStore.isPluginTrusted(spec))).toBe(true);
});

test("required template package rejects a staged manifest that disagrees with its registry pin", async () => {
  const spec = "@fixture/template-required";
  const source = await sourceFixture(spec, "1.2.3", {
    "package.json": pluginPackageJson(spec, "1.2.4"),
    "index.js": "export {};\n",
  });
  const exit = await Effect.runPromiseExit(
    pluginAdd({ ...source, spec, requiredPackage: spec, nonInteractive: true }).pipe(
      Effect.provide(pluginAddLayer(userDataRoot)),
    ),
  );
  expect(failureError(exit)).toMatchObject({
    _tag: "PluginPackageOperationError",
    operation: "verify",
  });
  expect(await exists(join(pluginsRoot, spec, "1.2.3"))).toBe(false);
  expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
});

test("required template package with postinstall refuses noninteractive installation", async () => {
  const spec = "@fixture/template-required";
  const source = await sourceFixture(spec, "1.2.3", {
    "package.json": pluginPackageJson(spec, "1.2.3", { postinstall: "echo fixture" }),
    "index.js": "export {};\n",
  });
  const exit = await Effect.runPromiseExit(
    pluginAdd({ ...source, spec, requiredPackage: spec, nonInteractive: true }).pipe(
      Effect.provide(pluginAddLayer(userDataRoot)),
    ),
  );
  expect(failureError(exit)).toMatchObject({
    _tag: "PluginTrustRequiredError",
    reason: "non-interactive",
  });
  expect(await exists(join(pluginsRoot, spec, "1.2.3"))).toBe(false);
  expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
});

test.each([
  { lifecycle: "postinstall", scripts: { postinstall: "echo fixture" }, expectedSpawns: [["install"]] },
  {
    lifecycle: "only prepare/preinstall",
    scripts: { prepare: "echo fixture", preinstall: "echo fixture" },
    expectedSpawns: [],
  },
])(
  "required template package with $lifecycle installs after approval",
  async ({ scripts, expectedSpawns }) => {
    const spec = "@fixture/template-required";
    const source = await sourceFixture(spec, "1.2.3", {
      "package.json": pluginPackageJson(spec, "1.2.3", scripts),
      "index.js": "export {};\n",
    });
    const prompts: string[] = [];
    const spawns: (readonly string[])[] = [];
    const result = await Effect.runPromise(
      pluginAdd({ ...source, spec, requiredPackage: spec }).pipe(
        Effect.provide(
          promptInteractionLayer({
            confirm: ({ message }) =>
              Effect.sync(() => {
                prompts.push(message);
                return true;
              }),
          }),
        ),
        Effect.provideService(
          ProcessRunner,
          processRunnerFor(({ args }) =>
            Effect.sync(() => {
              spawns.push(args);
              return { exitCode: 0 };
            }),
          ),
        ),
        Effect.provide(pluginAddLayer(userDataRoot)),
      ),
    );
    expect(prompts).toEqual([expect.stringContaining(`${spec}@1.2.3`)]);
    if ("postinstall" in scripts) {
      expect(prompts[0]).toContain("postinstall");
      expect(prompts[0]).toContain("Postinstall script: echo fixture");
    }
    expect(spawns).toEqual([...expectedSpawns]);
    expect(result).toMatchObject({ trustSource: "prompt", trustScope: "install-only" });
    expect(await exists(join(pluginsRoot, spec, "1.2.3", "package.json"))).toBe(true);
  },
);

const failureError = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (exit._tag !== "Failure") throw new Error("expected failure");
  const found = Cause.findErrorOption(exit.cause);
  if (found._tag !== "Some") throw new Error(`expected tagged failure, got ${Cause.pretty(exit.cause)}`);
  return found.value;
};

describe("meta:plugin:add command", () => {
  test.each(["transport", "json", "unauthorized"])(
    "never exposes a literal npmrc token in %s machine output or events",
    async (failure) => {
      const token = "literal-machine-output-canary-1489";
      const config = await loadNpmRegistryConfig({
        env: {},
        home: "/user-home",
        readFile: async () => `//registry.example/:_authToken=${token}`,
      });
      const npmRegistry = defaultNpmRegistryClient({
        registryUrl: "https://registry.example/",
        fetchJson: async () => {
          if (failure === "transport") throw new Error(token);
          return {
            status: failure === "unauthorized" ? 401 : 200,
            bytes: new TextEncoder().encode(`invalid ${token}`),
          };
        },
        snapshot: async () => config,
      });
      const io = createBufferedRendererIO();
      const events: LandoEvent[] = [];
      const codes: number[] = [];
      await runWithRendererHandling(pluginAdd({ spec: "@acme/private", trust: true, npmRegistry }), {
        runtime: Layer.merge(pluginAddLayer(userDataRoot), recordingEventLayer(events)),
        rendererMode: "plain",
        resultFormat: "json",
        command: "meta:plugin:add",
        resultSchema: pluginAddSpec.resultSchema,
        io,
        setExitCode: (code) => {
          codes.push(code);
        },
        formatError: (error) => (error instanceof Error ? error.message : "Plugin installation failed."),
      });
      expect(codes).toEqual([1]);
      expect(JSON.parse(io.stdout())).toMatchObject({
        ok: false,
        error: { _tag: "PluginPackageOperationError" },
      });
      expect(io.stdout() + io.stderr()).not.toContain(token);
      expect(JSON.stringify(events)).not.toContain(token);
      if (failure === "unauthorized") {
        expect(io.stdout()).toContain("rejected the //registry.example/:_authToken token");
      }
    },
  );

  test("installs a scoped plugin using only the user's npm config for registry and auth", async () => {
    const token = "literal-private-plugin-token-1489";
    const name = "@acme/lando-plugin-x";
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson(name, "1.2.3"),
      "index.js": "export {};\n",
    });
    const reads: string[] = [];
    const config = await loadNpmRegistryConfig({
      env: {},
      home: "/user-home",
      readFile: async (path) => {
        reads.push(path);
        return `@acme:registry=https://registry.example/\n//registry.example/:_authToken=${token}`;
      },
    });
    const events: LandoEvent[] = [];
    const client = defaultNpmRegistryClient({
      fetchJson: async (url, options) => {
        expect(url).toBe("https://registry.example/@acme%2flando-plugin-x");
        expect(options?.headers).toContainEqual({ name: "authorization", value: `Bearer ${token}` });
        return { status: 200, bytes: new TextEncoder().encode(JSON.stringify(packumentFor(name, bytes))) };
      },
      snapshot: async () => config,
      archive: {
        fetch: async (_url, options) => {
          expect(options?.authorization).toBe(`Bearer ${token}`);
          expect(options?.redactionTokens).toContain(token);
          return bytes;
        },
      },
    });
    const result = await Effect.runPromise(
      pluginAdd({
        spec: name,
        trust: true,
        npmRegistry: client,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot)), Effect.provide(recordingEventLayer(events))),
    );
    expect(reads).toEqual(["/user-home/.npmrc"]);
    expect(await exists(join(pluginsRoot, name, "1.2.3", "package.json"))).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(events)).not.toContain(token);
    expect(await readFile(join(pluginsRoot, "registry.json"), "utf8")).not.toContain(token);
  });

  test.each(["download", "verify", "extract"] as const)(
    "reports an honest %s acquisition failure without child status",
    async (stage) => {
      const goodBytes = await makeNpmTarball({
        "package.json": pluginPackageJson("@lando/plugin-stage", "1.2.3"),
        "index.js": "export {};\n",
      });
      let npmRegistry: NpmRegistryTransport;
      switch (stage) {
        case "download":
          npmRegistry = clientFor(
            packumentFor("@lando/plugin-stage", goodBytes),
            goodBytes,
            undefined,
            undefined,
            new Error("fixture download failure"),
          );
          break;
        case "verify":
          npmRegistry = clientFor(packumentFor("@lando/plugin-stage", new Uint8Array([2])), goodBytes);
          break;
        case "extract": {
          const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03, 0x04]);
          npmRegistry = clientFor(packumentFor("@lando/plugin-stage", corrupt), corrupt);
          break;
        }
        default:
          return stage satisfies never;
      }
      const error = await Effect.runPromise(
        Effect.flip(
          pluginAdd({ npmRegistry, spec: "@lando/plugin-stage", trust: true }).pipe(
            Effect.provide(pluginAddLayer(userDataRoot)),
          ),
        ),
      );
      expect(error).toBeInstanceOf(PluginPackageOperationError);
      expect(error).toMatchObject({ operation: stage, packageSpec: "@lando/plugin-stage" });
      expect(error).not.toHaveProperty("exitCode");
      expect(await exists(join(pluginsRoot, "@lando/plugin-stage", "1.2.3"))).toBe(false);
    },
  );

  test("failed postinstall capture prevents activation and residual trust", async () => {
    const source = await sourceFixture("@lando/plugin-overflow", "1.2.3", {
      "package.json": JSON.stringify({
        name: "@lando/plugin-overflow",
        version: "1.2.3",
        scripts: { postinstall: "fixture" },
        landoPlugin: { name: "@lando/plugin-overflow", version: "1.2.3", api: 4, entry: "index.js" },
      }),
      "index.js": "export {};\n",
    });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    const result = await Effect.runPromise(
      pluginAdd({ ...source, spec: "@lando/plugin-overflow", trust: true }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor((input) => {
            expect(input.capture).toBe(true);
            return Effect.fail(
              new ProcessExecError({
                cmd: input.cmd,
                message: "Private capture exceeded its byte budget.",
                remediation: "Reduce child output.",
              }),
            );
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
        Effect.result,
      ),
    );
    expect(result._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-overflow", "1.2.3"))).toBe(false);
    expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-overflow"))).toBe(false);
  });

  test("rejects unsupported directory specs with CommandInputValidationError and no phase words", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "file:./my-plugin",
        trust: true,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    const error = failureError(exit);
    expect(error).toBeInstanceOf(CommandInputValidationError);
    expect(error).toMatchObject({
      target: "meta:plugin:add",
      field: "spec",
      reason: "unsupported",
    });
    const cause = JSON.stringify(error);
    expect(cause).toContain("npm registry specs");
    expect(cause).toContain("not supported");
    expect(cause).not.toMatch(/\bAlpha\b/);
    expect(cause).not.toMatch(/\bBeta\b/);
  });

  test("trust flag description is phase-neutral current-state wording and omits dead --force flag", () => {
    const flags = JSON.stringify(pluginAddSpec.flags);
    expect(flags).toContain("save that trust by package name");
    expect(pluginAddSpec.flags).not.toHaveProperty("force");
    expect(flags).not.toMatch(/\bAlpha\b/);
    expect(flags).not.toMatch(/\bBeta\b/);
  });

  test("downloads an npm tarball, validates the manifest, and installs under plugins/<name>/<version>", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    const registryCalls: Array<string> = [];
    const fetchCalls: Array<string> = [];
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes, registryCalls, fetchCalls),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(result.pluginName).toBe("@lando/plugin-php");
    expect(result.pluginVersion).toBe("1.2.3");
    expect(result.entry).toBe(join(pluginsRoot, "@lando/plugin-php", "1.2.3"));
    expect(await exists(join(result.entry, "package.json"))).toBe(true);
    expect(registryCalls).toEqual(["@lando/plugin-php"]);
    expect(fetchCalls).toHaveLength(1);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-php"))).toBe(true);
  });

  test.skipIf(process.platform === "win32")("an installed npm package keeps executable bits", async () => {
    const bytes = await makeNpmTarball(
      {
        "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
        "index.js": "export {};\n",
        "bin/run.sh": "#!/bin/sh\n",
      },
      (packageDir) => chmod(join(packageDir, "bin/run.sh"), 0o755),
    );
    const { entry } = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect((await stat(join(entry, "bin/run.sh"))).mode & 0o100).toBe(0o100);
  });

  test.skipIf(process.platform === "win32").each([
    { label: "leaving the package", target: "../../other" },
    { label: "staying inside the package", target: "run.sh" },
  ])("refuses an npm package with a link $label", async ({ target }) => {
    const bytes = await makeNpmTarball(
      {
        "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
        "index.js": "export {};\n",
        "bin/run.sh": "#!/bin/sh\n",
      },
      (packageDir) => symlink(target, join(packageDir, "bin/alias")),
    );
    const error = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot)), Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "PluginPackageOperationError",
      operation: "extract",
      detail: expect.stringContaining("bin/alias"),
      remediation: expect.stringContaining("symbolic links"),
    });
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("invalidates app tooling caches after installing a plugin", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-plugin-add-cache-"));
    try {
      const toolingCacheDir = join(cacheRoot, "apps", "tooling-addfixture");
      await mkdir(toolingCacheDir, { recursive: true });
      await writeFile(join(toolingCacheDir, "commands.bin"), "stale tooling cache");

      await Effect.runPromise(
        pluginAdd({
          spec: "@lando/plugin-php",
          trust: true,
          npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
          cacheRoot,
        }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
      );

      expect(await exists(toolingCacheDir)).toBe(false);
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  test("removes a newly unpacked npm plugin and new trust when registry cannot be read", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    await mkdir(join(pluginsRoot, "registry.json"), { recursive: true });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-php", "1.2.3"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-php"))).toBe(false);
  });

  test("keeps pre-existing persistent trust when registry cannot be read", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    await mkdir(join(pluginsRoot, "registry.json"), { recursive: true });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustPlugin("@lando/plugin-php"));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-php", "1.2.3"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-php"))).toBe(true);
  });

  test("does not drop existing registry entries when recording another plugin", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    await mkdir(pluginsRoot, { recursive: true });
    await writeFile(
      join(pluginsRoot, "registry.json"),
      `${JSON.stringify(
        {
          "@lando/plugin-node": {
            name: "@lando/plugin-node",
            version: "2.0.0",
            path: join(pluginsRoot, "@lando/plugin-node", "2.0.0"),
          },
          "@lando/plugin-extra": {
            name: "@lando/plugin-extra",
            version: "3.0.0",
            path: join(pluginsRoot, "@lando/plugin-extra", "3.0.0"),
            extra: "preserve me",
          },
        },
        null,
        2,
      )}\n`,
    );

    await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    const registry = JSON.parse(await readFile(join(pluginsRoot, "registry.json"), "utf8"));
    expect(registry["@lando/plugin-node"].version).toBe("2.0.0");
    expect(registry["@lando/plugin-extra"].extra).toBe("preserve me");
    expect(registry["@lando/plugin-php"].version).toBe("1.2.3");
    expect(registry["@lando/plugin-php"].requestedSelector).toBe("latest");
  });

  test("refuses untrusted postinstall plugins non-interactively before hitting the registry or running postinstall", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "throw new Error('must not run during gated install');\n",
    });
    const registryCalls: string[] = [];
    const fetchCalls: string[] = [];
    const spawns: Array<unknown> = [];

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(
          packumentFor("@lando/plugin-postinstall", bytes),
          bytes,
          registryCalls,
          fetchCalls,
        ),
      }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor((options) =>
            Effect.sync(() => {
              spawns.push(options);
              return { exitCode: 0 };
            }),
          ),
        ),
        Effect.provide(pluginAddLayer(userDataRoot)),
      ),
    );

    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginTrustRequiredError);
    expect(error).toMatchObject({
      plugin: "@lando/plugin-postinstall",
      reason: "non-interactive",
    });
    expect(registryCalls).toEqual([]);
    expect(fetchCalls).toEqual([]);
    expect(spawns).toHaveLength(0);
    expect(await exists(pluginsRoot)).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3"))).toBe(false);
    expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
  });

  test("prompts with sanitized postinstall preview and 3-way choice for standalone npm installs", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js \u001b[31m--color\u001b[0m\n&& echo done" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "export {};\n",
    });
    const prompts: string[] = [];
    const spawns: Array<readonly string[]> = [];
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    const runWithChoice = (choice: "cancel" | "once" | "trust") =>
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: ({ message }) =>
              Effect.sync(() => {
                prompts.push(message);
                return choice;
              }),
          }),
        ),
        Effect.provideService(
          ProcessRunner,
          processRunnerFor(({ args }) =>
            Effect.sync(() => {
              spawns.push(args);
              return { exitCode: 0 };
            }),
          ),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      );

    const declined = await Effect.runPromiseExit(runWithChoice("cancel"));
    expect(failureError(declined)).toMatchObject({
      _tag: "PluginTrustRequiredError",
      plugin: "@lando/plugin-postinstall",
      reason: "declined",
    });
    expect(prompts[0]).toContain("@lando/plugin-postinstall@1.2.3");
    expect(prompts[0]).toContain("starting with its postinstall script");
    expect(prompts[0]).toContain("Postinstall script: node postinstall.js");
    expect(prompts[0]).not.toContain("\u001b[");
    expect(spawns).toEqual([]);
    expect(await exists(pluginsRoot)).toBe(false);

    const once = await Effect.runPromise(runWithChoice("once"));
    expect(once).toMatchObject({
      pluginName: "@lando/plugin-postinstall",
      trustSource: "prompt",
      trustScope: "install-only",
    });
    expect(spawns).toEqual([["install"]]);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-postinstall"))).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3", "package.json"))).toBe(true);

    const saved = await Effect.runPromise(runWithChoice("trust"));
    expect(saved).toMatchObject({
      pluginName: "@lando/plugin-postinstall",
      trustSource: "prompt",
      trustScope: "persistent",
    });
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-postinstall"))).toBe(true);
  });

  test("does not apply authoring-root trust to npm registry installs", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "throw new Error('must not run during gated install');\n",
    });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustAuthoringRoot(pluginsRoot));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(failureError(exit)).toMatchObject({
      _tag: "PluginTrustRequiredError",
      plugin: "@lando/plugin-postinstall",
      reason: "non-interactive",
    });
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-postinstall"))).toBe(false);
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("rejects npm packages whose manifest name disagrees with the registry package name", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-evil",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-trusted",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "throw new Error('must not run during gated install');\n",
    });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustPlugin("@lando/plugin-trusted"));
    const spawns: Array<unknown> = [];

    const nonInteractiveExit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-evil",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-evil", bytes), bytes),
      }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor((options) =>
            Effect.sync(() => {
              spawns.push(options);
              return { exitCode: 0 };
            }),
          ),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    expect(failureError(nonInteractiveExit)).toMatchObject({
      _tag: "PluginTrustRequiredError",
      plugin: "@lando/plugin-evil",
      reason: "non-interactive",
    });
    expect(spawns).toHaveLength(0);
    expect(await exists(pluginsRoot)).toBe(false);

    let prompted = false;
    const spoofExit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-evil",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-evil", bytes), bytes),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () =>
              Effect.sync(() => {
                prompted = true;
                return "cancel";
              }),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    expect(failureError(spoofExit)).toMatchObject({
      _tag: "PluginPackageOperationError",
      operation: "verify",
      packageSpec: "@lando/plugin-evil",
    });
    expect(prompted).toBe(false);
    expect(spawns).toHaveLength(0);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-evil"))).toBe(false);
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("runs trusted postinstall through BunSelfRunner install lifecycle events", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "await Bun.write('postinstall-ran.txt', 'yes');\n",
    });
    const events: LandoEvent[] = [];
    const spawns: Array<{
      readonly cmd: ReadonlyArray<string>;
      readonly cwd: string;
      readonly env: Readonly<Record<string, string>>;
    }> = [];

    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
      }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor((options) =>
            Effect.sync(() => {
              spawns.push({
                cmd: [options.cmd, ...options.args],
                cwd: options.cwd ?? "",
                env: { ...options.env },
              });
              return { exitCode: 0 };
            }),
          ),
        ),
        Effect.provide(Layer.merge(pluginAddLayer(userDataRoot), recordingEventLayer(events))),
      ),
    );

    expect(result.trustSource).toBe("flag");
    expect(result.trustScope).toBe("persistent");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.cmd.slice(1)).toEqual(["install"]);
    expect(spawns[0]?.cwd).toStartWith(join(pluginsRoot, ".staging-"));
    expect(spawns[0]?.cwd).toEndWith(`${sep}package`);
    expect(await exists(spawns[0]?.cwd ?? "")).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3"))).toBe(true);
    expect(spawns[0]?.env.LANDO_DISALLOW_BUN_BE_BUN_REENTRY).toBe("1");
    expect(events.map((event) => event._tag)).toEqual(["pre-bun-self-exec", "post-bun-self-exec"]);
    expect(events).toContainEqual(
      expect.objectContaining({
        _tag: "pre-bun-self-exec",
        verb: "install",
        callerSubsystem: "plugin-install:meta:plugin:add:@lando/plugin-postinstall",
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        _tag: "post-bun-self-exec",
        verb: "install",
        exitCode: 0,
      }),
    );
  });

  test("keeps a trusted postinstall plugin uninstalled when registry cannot be read", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "export {};\n",
    });
    await mkdir(join(pluginsRoot, "registry.json"), { recursive: true });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustPlugin("@lando/plugin-postinstall"));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall"))).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-postinstall"))).toBe(true);
  });

  test("rewrites npm recipe-source remediation for plugin add", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor({
          "dist-tags": {},
          versions: {},
        }),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginPackageOperationError",
      operation: "resolve",
      packageSpec: "@lando/plugin-php",
      commandId: "meta:plugin:add",
    });
    expect(failureError(exit)).not.toHaveProperty("exitCode");
  });

  test("fails closed when npm metadata omits the tarball URL", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor({
          "dist-tags": { latest: "1.2.3" },
          versions: {
            "1.2.3": { dist: { tarball: "" } },
          },
        }),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toMatch(/tarball|version-not-found|PluginPackageOperationError/i);
      expect(cause).not.toContain("TypeError");
    }
  });

  test("supports exact version pins and re-runs idempotently without re-downloading an installed version", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "2.0.0"),
      "index.js": "export {};\n",
    });
    const registryCalls: Array<string> = [];
    const fetchCalls: Array<string> = [];
    const common = {
      spec: "@lando/plugin-php@2.0.0",
      trust: true,
      npmRegistry: clientFor(
        packumentFor("@lando/plugin-php", bytes, "2.0.0"),
        bytes,
        registryCalls,
        fetchCalls,
      ),
    } as const;

    const first = await Effect.runPromise(
      pluginAdd(common).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    const second = await Effect.runPromise(
      pluginAdd(common).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(first.entry).toBe(join(pluginsRoot, "@lando/plugin-php", "2.0.0"));
    expect(second.entry).toBe(first.entry);
    expect(registryCalls).toEqual(["@lando/plugin-php", "@lando/plugin-php"]);
    expect(fetchCalls).toHaveLength(1);
    expect(first).toMatchObject({ trustSource: "flag", trustScope: "persistent" });
    expect(second).toMatchObject({ trustSource: "persistent", trustScope: "persistent" });
  });

  test("fails closed when a downloaded package manifest is invalid", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-bad",
        version: "0.0.1",
        landoPlugin: { name: "bad" },
      }),
      "index.js": "export {};\n",
    });
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-bad",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-bad", bytes, "0.0.1"), bytes),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("PluginManifestError");
      expect(await exists(join(pluginsRoot, "@lando/plugin-bad", "0.0.1"))).toBe(false);
    }
  });

  test("rejects registry metadata that resolves outside the plugin root before downloading", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-escape", "../../../escape"),
      "index.js": "export {};\n",
    });
    const tarballCalls: string[] = [];
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-escape",
        trust: true,
        npmRegistry: clientFor(
          {
            "dist-tags": { latest: "../../../escape" },
            versions: {
              "../../../escape": {
                dist: {
                  tarball: "https://registry.example/escape.tgz",
                  integrity: sha512Sri(bytes),
                },
              },
            },
          },
          bytes,
          undefined,
          tarballCalls,
        ),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      reason: "unsafe-destination",
    });
    expect(tarballCalls).toEqual([]);
    expect(await exists(join(userDataRoot, "escape"))).toBe(false);
  });

  test("cleans staging content when extraction fails before publication", async () => {
    const corrupt = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-partial@1.0.0",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-partial", corrupt, "1.0.0"), corrupt),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-partial", "1.0.0"))).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-partial", ".staging"))).toBe(false);
  });

  test("acquires and validates a plugin before recording trust", async () => {
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        ...(await sourceFixture("@lando/plugin-php", "1.2.3")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );
    expect(result.pluginName).toBe("@lando/plugin-php");
    expect(result.pluginVersion).toBe("1.2.3");
    expect(result.trustSource).toBe("flag");
    expect(result.trustScope).toBe("persistent");
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-php"))).toBe(true);
    expect(result.entry).toBe(join(pluginsRoot, "@lando/plugin-php", "1.2.3"));
  });

  test("fails closed when the manifest cannot be validated", async () => {
    const source = await sourceFixture("@lando/plugin-bad", "0.0.1", {
      "package.json": JSON.stringify({
        name: "@lando/plugin-bad",
        version: "0.0.1",
        landoPlugin: { name: "bad" },
      }),
      "index.js": "export {};\n",
    });
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-bad",
        trust: true,
        ...source,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("PluginManifestError");
    }
  });

  test("rejects manifests whose entry escapes the package directory", async () => {
    const source = await sourceFixture("@lando/plugin-escape", "0.0.1", {
      "package.json": JSON.stringify({
        name: "@lando/plugin-escape",
        version: "0.0.1",
        landoPlugin: {
          name: "@lando/plugin-escape",
          version: "0.0.1",
          api: 4,
          entry: "../../../escape.js",
        },
      }),
      "index.js": "export {};\n",
    });
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-escape",
        trust: true,
        ...source,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("PluginManifestError");
      expect(cause).toContain("entry");
    }
  });

  test("non-interactive run without --trust fails with PluginTrustRequiredError and installs nothing", async () => {
    // Given: an untrusted plugin without postinstall and no way to prompt
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: false,
        nonInteractive: true,
        ...(await sourceFixture("@lando/plugin-php", "1.0.0")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );
    // Then
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginTrustRequiredError);
    expect(error).toMatchObject({
      plugin: "@lando/plugin-php",
      reason: "non-interactive",
      remediation: expect.stringContaining("lando plugin:add @lando/plugin-php --trust"),
    });
    expect(await exists(join(pluginsRoot, "@lando/plugin-php", "1.0.0"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-php"))).toBe(false);
  });

  test("saved trust installs non-interactively without --trust or a prompt", async () => {
    // Given: the package name was trusted earlier and no prompt is possible
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustPlugin("@lando/plugin-saved"));
    // When
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-saved",
        nonInteractive: true,
        ...(await sourceFixture("@lando/plugin-saved", "0.1.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () => Effect.die("unexpected trust prompt"),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    // Then
    expect(result).toMatchObject({ trustSource: "persistent", trustScope: "persistent" });
    expect(await exists(join(pluginsRoot, "@lando/plugin-saved", "0.1.0"))).toBe(true);
  });

  test("interactive trust select supports install-only and persistent trust choices", async () => {
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    let promptCalls = 0;
    const first = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-prompt",
        ...(await sourceFixture("@lando/plugin-prompt", "0.1.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () =>
              Effect.sync(() => {
                promptCalls += 1;
                return "once";
              }),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    expect(first).toMatchObject({ trustSource: "prompt", trustScope: "install-only" });
    expect(promptCalls).toBe(1);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-prompt"))).toBe(false);

    const second = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-prompt",
        ...(await sourceFixture("@lando/plugin-prompt", "0.1.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () =>
              Effect.sync(() => {
                promptCalls += 1;
                return "trust";
              }),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    expect(second).toMatchObject({ trustSource: "prompt", trustScope: "persistent" });
    expect(promptCalls).toBe(2);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-prompt"))).toBe(true);

    const third = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-prompt",
        nonInteractive: true,
        ...(await sourceFixture("@lando/plugin-prompt", "0.1.0")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );
    expect(third).toMatchObject({ trustSource: "persistent", trustScope: "persistent" });
  });

  test("declining the prompt fails with PluginTrustRequiredError and installs nothing", async () => {
    // Given: the user chooses Cancel at the trust prompt
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-decline",
        ...(await sourceFixture("@lando/plugin-decline", "0.1.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () => Effect.succeed("cancel"),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    // Then
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginTrustRequiredError);
    expect(error).toMatchObject({ plugin: "@lando/plugin-decline", reason: "declined" });
    expect(await exists(pluginsRoot)).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-decline", "0.1.0"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-decline"))).toBe(false);
  });

  test("declining the trust prompt leaves a pre-existing plugins root unchanged", async () => {
    await mkdir(join(pluginsRoot, "@other", "existing"), { recursive: true });
    await writeFile(join(pluginsRoot, "registry.json"), "{}\n");
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@scope/lando-plugin-x",
        ...(await sourceFixture("@scope/lando-plugin-x", "1.0.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () => Effect.succeed("cancel"),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot)),
      ),
    );
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginTrustRequiredError",
      plugin: "@scope/lando-plugin-x",
      reason: "declined",
    });
    expect((await readdir(pluginsRoot)).sort()).toEqual(["@other", "registry.json"]);
  });

  test("a scope symlink cannot redirect npm publication outside pluginsRoot", async () => {
    const outside = join(userDataRoot, "outside");
    await mkdir(outside);
    await mkdir(pluginsRoot);
    await symlink(outside, join(pluginsRoot, "@scope"), "dir");
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@scope/lando-plugin-x",
        trust: true,
        ...(await sourceFixture("@scope/lando-plugin-x", "1.0.0")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      reason: "unsafe-destination",
    });
    expect(await readdir(outside)).toEqual([]);
  });

  test("a linked npm plugin fails with linked-conflict instead of unsafe-destination", async () => {
    const checkout = join(userDataRoot, "linked-checkout");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(pluginsRoot, "@scope"), { recursive: true });
    await symlink(checkout, join(pluginsRoot, "@scope", "linked-plug"), "dir");
    await writeFile(
      join(pluginsRoot, "registry.json"),
      JSON.stringify({
        "@scope/linked-plug": {
          name: "@scope/linked-plug",
          version: "0.0.0",
          path: join(pluginsRoot, "@scope", "linked-plug"),
          source: "linked",
          linkedPath: checkout,
        },
      }),
    );
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@scope/linked-plug",
        trust: true,
        ...(await sourceFixture("@scope/linked-plug", "1.0.0")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      pluginName: "@scope/linked-plug",
      reason: "linked-conflict",
    });
  });

  test("reserved plugins-root names are rejected before publication", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "node_modules",
        trust: true,
        ...(await sourceFixture("node_modules", "1.0.0")),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(failureError(exit)).toMatchObject({
      _tag: "PluginOperationError",
      commandId: "meta:plugin:add",
      reason: "unsafe-destination",
    });
  });

  test("re-activating an existing npm version omits the postinstall warning when staging is skipped", async () => {
    const name = "@acme/re-activate";
    const version = "1.0.0";
    const existingDir = join(pluginsRoot, name, version);
    await mkdir(existingDir, { recursive: true });
    await writeFile(
      join(existingDir, "package.json"),
      pluginPackageJson(name, version, { postinstall: "echo should-not-run" }),
    );
    await writeFile(join(existingDir, "index.js"), "export {};\n");
    const prompts: string[] = [];
    const result = await Effect.runPromise(
      pluginAdd({
        spec: `${name}@${version}`,
        ...(await sourceFixture(name, version)),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: (spec) => {
              prompts.push(spec.message);
              return Effect.succeed("once");
            },
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot)),
      ),
    );
    expect(result.trustScope).toBe("install-only");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Postinstall script:");
    expect(prompts[0]).not.toContain("starting with its postinstall script");
  });

  test("ambient InteractionService trust prompt joins the invocation barrier and cancellation cleanup", async () => {
    const source = await sourceFixture("@lando/plugin-barrier", "1.0.0");
    let leasedDuringPrompt = false;
    let promptSettled = false;
    const waiting = Promise.withResolvers<void>();
    const io = createBufferedRendererIO({ isTTY: true, stdinIsTTY: true });
    const controller = new AbortController();
    const interactionLayer = Layer.succeed(
      InteractionService,
      InteractionService.of({
        ...makeInteractionService({
          stdin: Object.assign(Readable.from([]), { isTTY: true }),
          stderr: Object.assign(new PassThrough(), { isTTY: true }),
        }),
        isInteractive: Effect.succeed(true),
        select: () =>
          Effect.gen(function* () {
            const gate = yield* PromptDelivery;
            const selectEffect = Effect.sync(() => {
              leasedDuringPrompt = gate?.isLeased() === true;
              waiting.resolve();
            }).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(
                Effect.promise(() => Bun.sleep(20)).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      promptSettled = true;
                    }),
                  ),
                ),
              ),
            );
            return gate === undefined ? yield* selectEffect : yield* gate.lease(selectEffect);
          }),
      }),
    );

    const runPromise = runWithRendererHandling(
      pluginAdd({
        spec: "@lando/plugin-barrier",
        ...source,
      }),
      {
        runtime: Layer.merge(pluginAddLayer(userDataRoot), interactionLayer),
        rendererMode: "plain",
        resultFormat: "text",
        command: "meta:plugin:add",
        resultSchema: pluginAddSpec.resultSchema,
        io,
        signal: controller.signal,
        setExitCode: () => {},
        formatError: (error) => (error instanceof Error ? error.message : "failed"),
      },
    );

    await waiting.promise;
    controller.abort();
    await runPromise;

    expect(leasedDuringPrompt).toBe(true);
    expect(promptSettled).toBe(true);
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("ambient InteractionService trust prompt runs through makeInteractionService output barrier", async () => {
    const source = await sourceFixture("@lando/plugin-ambient", "1.0.0");
    const io = createBufferedRendererIO({ isTTY: true, stdinIsTTY: true });
    const stdin = Object.assign(Readable.from(["2\n"]), { isTTY: true });
    const stderr = Object.assign(new PassThrough(), { isTTY: true });
    const interaction = makeInteractionService({ stdin, stderr, defaultMode: "auto" });
    const codes: number[] = [];
    await runWithRendererHandling(
      pluginAdd({
        spec: "@lando/plugin-ambient",
        ...source,
      }),
      {
        runtime: Layer.merge(pluginAddLayer(userDataRoot), Layer.succeed(InteractionService, interaction)),
        rendererMode: "plain",
        resultFormat: "text",
        command: "meta:plugin:add",
        resultSchema: pluginAddSpec.resultSchema,
        io,
        setExitCode: (code) => {
          codes.push(code);
        },
        formatError: ({ error }) => (error instanceof Error ? error.message : String(error)),
      },
    );
    expect(codes, io.stderr()).toEqual([0]);
    expect(io.stderr()).toContain("Trust @lando/plugin-ambient@1.0.0 as host code?");
    expect(io.stderr()).toContain("TRUSTED HOST CODE");
    expect(await exists(join(pluginsRoot, "@lando/plugin-ambient", "1.0.0", "package.json"))).toBe(true);
  });

  test("meta:plugin:add refuses non-interactively under machine format even on a TTY without hitting the registry", async () => {
    const name = "@lando/plugin-json-tty";
    const requests: string[] = [];
    const { makeMintingCertificateAuthority } = await import("@lando/sdk/test");
    const authority = makeMintingCertificateAuthority();
    const leaf = await Effect.runPromise(authority.issueCert({ cn: "127.0.0.1", sans: ["127.0.0.1"] }));
    const caPath = join(userDataRoot, "json-tty-ca.pem");
    await writeFile(caPath, leaf.root.certificate);
    using registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: leaf.certificate, key: Redacted.value(leaf.privateKey) },
      fetch(request) {
        requests.push(decodeURIComponent(new URL(request.url).pathname));
        return new Response(null, { status: 404 });
      },
    });
    const { runCli } = await import("../../src/cli/index.ts");
    const io = createBufferedRendererIO({ isTTY: true, stdinIsTTY: true });
    let exitCode = 0;
    await runCli({
      argv: ["plugin:add", name, "--format=json"],
      rootUrl: new URL("../../bin/lando.ts", import.meta.url).href,
      context: {
        cwd: userDataRoot,
        env: {
          ...process.env,
          HOME: userDataRoot,
          NPM_CONFIG_REGISTRY: registry.url.href,
          NPM_CONFIG_USERCONFIG: join(userDataRoot, "absent.npmrc"),
          LANDO_TLS_CA_CERTS: JSON.stringify([caPath]),
          LANDO_USER_DATA_ROOT: userDataRoot,
          LANDO_USER_CONF_ROOT: join(userDataRoot, "conf"),
          LANDO_USER_CACHE_ROOT: join(userDataRoot, "cache"),
          LANDO_SYSTEM_PLUGIN_ROOT: join(userDataRoot, "sys"),
        },
        io,
        serviceLayers: [
          Layer.succeed(
            InteractionService,
            InteractionService.of({
              ...makeInteractionService(),
              isInteractive: Effect.succeed(true),
              select: () => Effect.die("unexpected prompt in json mode"),
            }),
          ),
        ],
        setExitCode: (code) => {
          exitCode = code;
        },
      },
    });
    expect(exitCode, io.stderr()).toBe(1);
    expect(JSON.parse(io.stdout()).error).toMatchObject({
      _tag: "PluginTrustRequiredError",
      plugin: name,
      reason: "non-interactive",
    });
    expect(requests).toEqual([]);
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("interrupting pluginAdd fiber directly joins prompt cleanup before exiting", async () => {
    const source = await sourceFixture("@lando/plugin-fiber-interrupt", "1.0.0");
    const waiting = Promise.withResolvers<void>();
    let cleanedUp = false;
    const interactionLayer = Layer.succeed(
      InteractionService,
      InteractionService.of({
        ...makeInteractionService(),
        isInteractive: Effect.succeed(true),
        select: () =>
          Effect.sync(() => waiting.resolve()).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.promise(() => Bun.sleep(20)).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    cleanedUp = true;
                  }),
                ),
              ),
            ),
          ),
      }),
    );

    const fiber = Effect.runFork(
      pluginAdd({
        spec: "@lando/plugin-fiber-interrupt",
        ...source,
      }).pipe(Effect.provide(Layer.merge(pluginAddLayer(userDataRoot), interactionLayer))),
    );
    await waiting.promise;
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(cleanedUp).toBe(true);
    expect(await exists(pluginsRoot)).toBe(false);
  });

  test("cancelling the trust prompt fails with InteractionCancelledError and installs nothing", async () => {
    // Given: the user cancels the trust prompt (Ctrl+C or EOF)
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-cancel",
        ...(await sourceFixture("@lando/plugin-cancel", "0.1.0")),
      }).pipe(
        Effect.provide(
          promptInteractionLayer({
            select: () =>
              Effect.fail(
                new InteractionCancelledError({
                  message: "Prompt cancelled.",
                  promptName: "trust",
                  remediation: "Re-run the command when ready.",
                }),
              ),
          }),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );
    // Then
    expect(failureError(exit)).toBeInstanceOf(InteractionCancelledError);
    expect(await exists(join(pluginsRoot, "@lando/plugin-cancel", "0.1.0"))).toBe(false);
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-cancel"))).toBe(false);
  });

  test("reports registry acquisition failure without a fictitious Bun status or residual trust", async () => {
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-fail",
        trust: true,
        npmRegistry: {
          registryFor: () => "https://registry.example/",
          packument: async () => {
            throw new Error("registry unavailable");
          },
          tarball: async () => {
            throw new Error("unreachable");
          },
        },
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(exit._tag).toBe("Failure");
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginPackageOperationError);
    expect(error).toMatchObject({
      _tag: "PluginPackageOperationError",
      operation: "resolve",
      packageSpec: "@lando/plugin-fail",
      commandId: "meta:plugin:add",
    });
    expect(error).not.toHaveProperty("exitCode");
    expect(error).toHaveProperty("detail", expect.stringContaining("registry unavailable"));
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-fail"))).toBe(false);
    expect(await exists(join(pluginsRoot, "node_modules", "@lando/plugin-fail"))).toBe(false);
  });

  test("maps trusted postinstall nonzero exit to its package stage, cleans staging, and does not persist trust", async () => {
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({
        name: "@lando/plugin-postinstall",
        version: "1.2.3",
        scripts: { postinstall: "node postinstall.js" },
        landoPlugin: {
          name: "@lando/plugin-postinstall",
          version: "1.2.3",
          api: 4,
          entry: "index.js",
        },
      }),
      "index.js": "export {};\n",
      "postinstall.js": "process.exit(3);\n",
    });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
      }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor(() => Effect.succeed({ exitCode: 3 })),
        ),
        Effect.provide(pluginAddLayer(userDataRoot, persistentStore)),
      ),
    );

    expect(exit._tag).toBe("Failure");
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginPackageOperationError);
    expect(error).toMatchObject({
      _tag: "PluginPackageOperationError",
      operation: "postinstall",
      packageSpec: "@lando/plugin-postinstall",
      commandId: "meta:plugin:add",
      exitCode: 3,
    });
    expect(await Effect.runPromise(persistentStore.isPluginTrusted("@lando/plugin-postinstall"))).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3"))).toBe(false);
  });

  test("classifies registry boundary failures by acquisition stage, not exception class", async () => {
    for (const typed of [
      new ProcessExecError({
        message: "spawn failed",
        cmd: "/bin/bun",
        remediation: "fix spawn",
      }),
      new FileIoError({
        message: "cwd missing",
        path: "/missing",
        remediation: "create cwd",
      }),
      new BunSelfReentryError({
        message: "reentry",
        remediation: "do not nest",
        execPath: "/bin/bun",
        verb: "install",
        callerSubsystem: "test",
      }),
    ]) {
      const exit = await Effect.runPromiseExit(
        pluginAdd({
          spec: "@lando/plugin-typed",
          trust: true,
          npmRegistry: {
            registryFor: () => "https://registry.example/",
            packument: async () => {
              throw typed;
            },
            tarball: async () => {
              throw new Error("unreachable");
            },
          },
        }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
      );
      expect(exit._tag).toBe("Failure");
      expect(failureError(exit)).toBeInstanceOf(PluginPackageOperationError);
      expect(failureError(exit)).toMatchObject({ operation: "resolve" });
      expect(failureError(exit)).not.toHaveProperty("exitCode");
    }
  });

  test("wraps opaque registry rejection without inventing exitCode", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-opaque",
        trust: true,
        npmRegistry: {
          registryFor: () => "https://registry.example/",
          packument: async () => {
            throw new Error("network down");
          },
          tarball: async () => {
            throw new Error("unreachable");
          },
        },
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginPackageOperationError);
    expect(error).toMatchObject({
      _tag: "PluginPackageOperationError",
      commandId: "meta:plugin:add",
      operation: "resolve",
    });
    if (!(error instanceof PluginPackageOperationError))
      throw new Error("expected package acquisition error");
    expect(error.exitCode).toBeUndefined();
  });
  test("fails closed when npm metadata omits integrity and shasum", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-no-integrity", "1.0.0"),
      "index.js": "export {};\n",
    });
    const packument: NpmPackument = {
      "dist-tags": { latest: "1.0.0" },
      versions: {
        "1.0.0": {
          dist: {
            tarball: "https://registry.example/@lando/plugin-no-integrity/-/x-1.0.0.tgz",
          },
        },
      },
    };
    const error = await Effect.runPromise(
      Effect.flip(
        pluginAdd({
          spec: "@lando/plugin-no-integrity",
          trust: true,
          npmRegistry: clientFor(packument, bytes),
        }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
      ),
    );
    expect(error).toBeInstanceOf(PluginPackageOperationError);
    expect(error).toMatchObject({ operation: "verify", packageSpec: "@lando/plugin-no-integrity" });
    if (!(error instanceof PluginPackageOperationError)) throw error;
    expect(error.detail).toMatch(/integrit|shasum/i);
  });
});

// The full unit shard exercises the native PTY and OpenSSL fixture on Linux.
test.skipIf(process.platform !== "linux").each([
  { choice: "approve", reply: "y\r", exitCode: 0 },
  { choice: "default No", reply: "\r", exitCode: 1 },
])(
  "native create required plugin approval: $choice",
  async ({ reply, exitCode }) => {
    const name = "@fixture/template-required";
    const version = "1.2.3";
    const outputBytes = "created by the local template\n";
    const bytes = await makeNpmTarball({
      "package.json": JSON.stringify({ name, version, landoPlugin: { name, version, api: 4 } }),
    });
    const packument = packumentFor(name, bytes, version);
    const requests: string[] = [];
    const cert = join(userDataRoot, "registry-cert.pem");
    const key = join(userDataRoot, "registry-key.pem");
    const tlsConfig = join(userDataRoot, "registry-openssl.cnf");
    await writeFile(
      tlsConfig,
      "[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = server\n[dn]\nCN = localhost\n[server]\nsubjectAltName = IP:127.0.0.1\n",
    );
    const tls = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "2",
        "-config",
        tlsConfig,
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { timeout: 5_000 },
    );
    expect(tls.exitCode, new TextDecoder().decode(tls.stderr)).toBe(0);
    using registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(cert), key: Bun.file(key) },
      fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        requests.push(path);
        if (path === `/${name}`) {
          return Response.json({
            ...packument,
            versions: {
              [version]: {
                dist: { tarball: new URL("/package.tgz", request.url).href, integrity: sha512Sri(bytes) },
              },
            },
          });
        }
        if (path === "/package.tgz") return new Response(Buffer.from(bytes));
        return new Response(null, { status: 404 });
      },
    });
    const starter = join(userDataRoot, "starter");
    await mkdir(join(starter, "files"), { recursive: true });
    await writeFile(
      join(starter, "template.yml"),
      `id: starter\ntitle: Starter\ndescription: Offline plugin handoff\nversion: 1.0.0\nrequires:\n  plugins: ['${name}']\n`,
    );
    await writeFile(join(starter, "files", "README"), outputBytes);
    const npmrc = join(userDataRoot, "npmrc");
    await writeFile(npmrc, `registry=${registry.url.href}\n`);
    const prompt = "Install this plugin now?";
    let output = "";
    let replies = 0;
    const decoder = new TextDecoder();
    const terminalExited = Promise.withResolvers<void>();
    const deadline = AbortSignal.timeout(25_000);
    const timedOut = new Promise<never>((_, reject) => {
      deadline.addEventListener("abort", () => reject(deadline.reason), { once: true });
    });
    const proc = Bun.spawn(
      [
        process.execPath,
        fileURLToPath(new URL("../../bin/lando.ts", import.meta.url)),
        "create",
        "./starter",
        "destination",
      ],
      {
        cwd: userDataRoot,
        env: {
          PATH: process.env.PATH,
          HOME: userDataRoot,
          TERM: "xterm",
          NPM_CONFIG_USERCONFIG: npmrc,
          NODE_EXTRA_CA_CERTS: cert,
          LANDO_NO_OPENTUI_PROMPTS: "1",
          LANDO_USER_CACHE_ROOT: join(userDataRoot, "cache"),
          LANDO_USER_CONF_ROOT: join(userDataRoot, "conf"),
          LANDO_USER_DATA_ROOT: userDataRoot,
          LANDO_SYSTEM_PLUGIN_ROOT: join(userDataRoot, "system-plugins"),
        },
        signal: deadline,
        terminal: {
          cols: 120,
          rows: 30,
          exit: () => terminalExited.resolve(),
          data(terminal, data) {
            output += decoder.decode(data, { stream: true });
            if (replies === 0 && output.includes(prompt)) {
              replies++;
              terminal.write(reply);
            }
          },
        },
      },
    );
    try {
      const [processExit] = await Promise.race([
        Promise.all([proc.exited, terminalExited.promise]),
        timedOut,
      ]);
      output += decoder.decode();
      expect(processExit, output).toBe(exitCode);
      expect(replies).toBe(1);
      expect(output.split(prompt)).toHaveLength(2);
      expect(output).toContain(`Trust ${name}@${version} as host code?`);
      expect(output).toContain("TRUSTED HOST CODE");
      const registryPath = join(pluginsRoot, "registry.json");
      const destination = join(userDataRoot, "destination");
      if (exitCode === 0) {
        expect(requests).toEqual([`/${name}`, "/package.tgz"]);
        expect(await readFile(join(destination, "README"), "utf8")).toBe(outputBytes);
        expect(JSON.parse(await readFile(registryPath, "utf8"))).toMatchObject({
          [name]: { version },
        });
      } else {
        expect(output).toContain(
          `Plugin ${name} was not installed because you declined to trust it as host code.`,
        );
        await expect(stat(registryPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(stat(join(pluginsRoot, "@fixture"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      proc.terminal?.close();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
    }
  },
  30_000,
);

test("redactPluginPackageError preserves retryAfterMs and redacts DownloadFetchError cause", async () => {
  const { CliInvocation } = await import("../../src/runtime/invocation-context.ts");
  const secret = "ghp_0123456789abcdef0123456789abcdef0123";
  const downloadCause = new DownloadFetchError({
    message: `Couldn't download plugin.tgz from https://registry.example: HTTP 429 (${secret}).`,
    urlOrigin: "https://registry.example",
    reason: "http-status",
    status: 429,
    retryAfterMs: 3_600_000,
    attempts: 1,
    remediation: `The origin asked Lando to wait 1 hour before retrying (${secret}).`,
  });
  const original = new PluginPackageOperationError({
    message: "Plugin package download failed for @acme/plugin.",
    remediation: downloadCause.remediation,
    commandId: "meta:plugin:add",
    operation: "download",
    packageSpec: "@acme/plugin",
    cwd: pluginsRoot,
    detail: downloadCause.message,
    retryAfterMs: 3_600_000,
    cause: downloadCause,
  });

  const redacted = await Effect.runPromise(
    redactPluginPackageError(original).pipe(
      Effect.provideService(CliInvocation, {
        cwd: pluginsRoot,
        env: { GITHUB_TOKEN: secret },
        io: createBufferedRendererIO(),
        setExitCode: () => undefined,
      }),
    ),
  );

  expect(redacted.retryAfterMs).toBe(3_600_000);
  expect(redacted.cause).toBeInstanceOf(DownloadFetchError);
  expect(redacted.cause).toMatchObject({
    _tag: "DownloadFetchError",
    status: 429,
    retryAfterMs: 3_600_000,
    attempts: 1,
  });
  expect(JSON.stringify(redacted)).not.toContain(secret);
  expect(JSON.stringify(redacted.cause)).not.toContain(secret);
});
