import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makePluginTrustStore } from "@lando/engine/plugins/trust-store";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  BunSelfReentryError,
  FileIoError,
  InteractionCancelledError,
  PluginPackageOperationError,
  PluginTrustRequiredError,
  ProcessExecError,
} from "@lando/sdk/errors";
import {
  ConfigService,
  EventService,
  type LandoEvent,
  PluginTrustStore,
  ProcessRunner,
} from "@lando/sdk/services";
import type { NpmPackument, NpmRegistryTransport } from "@lando/source-acquisition";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Effect, type Exit, Layer, Queue, Stream } from "effect";
import { pluginAddSpec } from "../../src/cli/command-specs/meta-plugin.ts";
import { pluginAdd } from "../../src/cli/commands/plugin-add.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary";
import type { InteractionPrompter } from "../../src/interaction/prompter.ts";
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

const makeNpmTarball = async (files: Readonly<Record<string, string>>): Promise<Uint8Array> => {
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
  const trustStore = new Set([spec]);
  const exit = await Effect.runPromiseExit(
    pluginAdd({ ...source, spec, requiredPackage: spec, trustStore, trust: true, nonInteractive: true }).pipe(
      Effect.provide(pluginAddLayer(userDataRoot)),
    ),
  );
  expect(failureError(exit)).toMatchObject({ _tag: "PluginTrustRequiredError" });
  expect(await exists(join(pluginsRoot, spec, "1.2.3"))).toBe(false);
  expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
  expect([...trustStore]).toEqual([spec]);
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
    const interaction: InteractionPrompter = {
      promptAll: async () => ({}),
      confirm: async ({ message }) => {
        prompts.push(message);
        return true;
      },
      select: async () => {
        throw new Error("unexpected select");
      },
    };
    const result = await Effect.runPromise(
      pluginAdd({ ...source, spec, requiredPackage: spec, interaction, trustStore: new Set<string>() }).pipe(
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
    if ("postinstall" in scripts) expect(prompts[0]).toContain("postinstall");
    expect(spawns).toEqual([...expectedSpawns]);
    expect(result.trustSource).toBe("prompt");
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
      await runWithRendererHandling(pluginAdd({ spec: "@acme/private", npmRegistry }), {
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
        trustStore: new Set<string>(),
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
    const trustStore = new Set<string>();
    const result = await Effect.runPromise(
      pluginAdd({ ...source, spec: "@lando/plugin-overflow", trust: true, trustStore }).pipe(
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
        Effect.provide(pluginAddLayer(userDataRoot)),
        Effect.result,
      ),
    );
    expect(result._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-overflow", "1.2.3"))).toBe(false);
    expect(await exists(join(pluginsRoot, "registry.json"))).toBe(false);
    expect(trustStore.size).toBe(0);
  });

  test("rejects unsupported directory specs with NotImplementedError and no phase words", async () => {
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "file:./my-plugin",
        trust: true,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const cause = JSON.stringify(exit.cause);
      expect(cause).toContain("NotImplementedError");
      expect(cause).toContain("npm registry specs");
      expect(cause).toContain("not supported");
      expect(cause).not.toMatch(/\bAlpha\b/);
      expect(cause).not.toMatch(/\bBeta\b/);
    }
  });

  test("trust flag description is phase-neutral current-state wording", () => {
    const flags = JSON.stringify(pluginAddSpec.flags);
    expect(flags).toContain("save that trust by package name");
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
    const trustStore = new Set<string>();
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes, registryCalls, fetchCalls),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(result.pluginName).toBe("@lando/plugin-php");
    expect(result.pluginVersion).toBe("1.2.3");
    expect(result.entry).toBe(join(pluginsRoot, "@lando/plugin-php", "1.2.3"));
    expect(await exists(join(result.entry, "package.json"))).toBe(true);
    expect(registryCalls).toEqual(["@lando/plugin-php"]);
    expect(fetchCalls).toHaveLength(1);
    expect(trustStore.has("@lando/plugin-php")).toBe(true);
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
    const trustStore = new Set<string>();

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-php", "1.2.3"))).toBe(false);
    expect(trustStore.has("@lando/plugin-php")).toBe(false);
  });

  test("keeps pre-existing trust when registry cannot be read", async () => {
    const bytes = await makeNpmTarball({
      "package.json": pluginPackageJson("@lando/plugin-php", "1.2.3"),
      "index.js": "export {};\n",
    });
    await mkdir(join(pluginsRoot, "registry.json"), { recursive: true });
    const trustStore = new Set<string>(["@lando/plugin-php"]);

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-php", bytes), bytes),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-php", "1.2.3"))).toBe(false);
    expect(trustStore.has("@lando/plugin-php")).toBe(true);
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
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    const registry = JSON.parse(await readFile(join(pluginsRoot, "registry.json"), "utf8"));
    expect(registry["@lando/plugin-node"].version).toBe("2.0.0");
    expect(registry["@lando/plugin-extra"].extra).toBe("preserve me");
    expect(registry["@lando/plugin-php"].version).toBe("1.2.3");
    expect(registry["@lando/plugin-php"].requestedSelector).toBe("latest");
  });

  test("installs postinstall plugins as untrusted/inert without requiring interactive trust", async () => {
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
    const spawns: Array<unknown> = [];

    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
        trustStore: new Set<string>(),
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

    expect(result.pluginName).toBe("@lando/plugin-postinstall");
    expect(result.trusted).toBe(false);
    expect(result.trustSource).toBe("untrusted");
    expect(spawns).toHaveLength(0);
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3", "package.json"))).toBe(true);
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
    const trustStore = new Set<string>();

    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(result.trusted).toBe(false);
    expect(result.trustSource).toBe("untrusted");
    expect(trustStore.has("@lando/plugin-postinstall")).toBe(false);
  });

  test("does not inherit persistent trust from an attacker-controlled manifest name", async () => {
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

    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-evil",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-evil", bytes), bytes),
        trustStore: new Set<string>(),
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

    expect(result.pluginName).toBe("@lando/plugin-trusted");
    expect(result.trusted).toBe(false);
    expect(result.trustSource).toBe("untrusted");
    expect(spawns).toHaveLength(0);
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
        trustStore: new Set<string>(),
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

    expect(result.trusted).toBe(true);
    expect(result.trustSource).toBe("flag");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.cmd.slice(1)).toEqual(["install"]);
    expect(spawns[0]?.cwd).toStartWith(join(pluginsRoot, "@lando/plugin-postinstall", ".staging-"));
    expect(spawns[0]?.cwd).toEndWith("/package");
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

  test("keeps an untrusted postinstall plugin uninstalled when registry cannot be read", async () => {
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
    await mkdir(join(pluginsRoot, "registry.json"), { recursive: true });
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustAuthoringRoot(pluginsRoot));
    const trustStore = new Set<string>();

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        nonInteractive: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-postinstall", "1.2.3"))).toBe(false);
    expect(trustStore.has("@lando/plugin-postinstall")).toBe(false);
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
        trustStore: new Set<string>(),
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
        trustStore: new Set<string>(),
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
    const trustStore = new Set<string>();
    const common = {
      spec: "@lando/plugin-php@2.0.0",
      trust: true,
      npmRegistry: clientFor(
        packumentFor("@lando/plugin-php", bytes, "2.0.0"),
        bytes,
        registryCalls,
        fetchCalls,
      ),
      trustStore,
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
    expect(second.trustSource).toBe("session");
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
        trustStore: new Set<string>(),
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
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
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
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );

    expect(exit._tag).toBe("Failure");
    expect(await exists(join(pluginsRoot, "@lando/plugin-partial", "1.0.0"))).toBe(false);
    expect(await exists(join(pluginsRoot, "@lando/plugin-partial", ".staging"))).toBe(false);
  });

  test("acquires and validates a plugin before recording trust", async () => {
    const trustStore = new Set<string>();
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: true,
        ...(await sourceFixture("@lando/plugin-php", "1.2.3")),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(result.pluginName).toBe("@lando/plugin-php");
    expect(result.pluginVersion).toBe("1.2.3");
    expect(result.trusted).toBe(true);
    expect(result.trustSource).toBe("flag");
    expect(trustStore.has("@lando/plugin-php")).toBe(true);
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
        trustStore: new Set<string>(),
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
        trustStore: new Set<string>(),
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
    const trustStore = new Set<string>();
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-php",
        trust: false,
        nonInteractive: true,
        ...(await sourceFixture("@lando/plugin-php", "1.0.0")),
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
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
    expect(trustStore.size).toBe(0);
  });

  test("saved trust installs non-interactively without --trust or a prompt", async () => {
    // Given: the package name was trusted earlier and no prompt is possible
    const persistentStore = makePluginTrustStore(join(userDataRoot, "plugin-trust.yml"));
    await Effect.runPromise(persistentStore.trustPlugin("@lando/plugin-saved"));
    const prompter = {
      confirmTrust: async (): Promise<boolean> => {
        throw new Error("unexpected trust prompt");
      },
    };
    // When
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-saved",
        nonInteractive: true,
        ...(await sourceFixture("@lando/plugin-saved", "0.1.0")),
        prompter,
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot, persistentStore))),
    );
    // Then
    expect(result.trustSource).toBe("persistent");
    expect(await exists(join(pluginsRoot, "@lando/plugin-saved", "0.1.0"))).toBe(true);
  });

  test("the default trust prompter routes confirmation through interaction.confirm", async () => {
    const interaction: InteractionPrompter = {
      promptAll: async () => ({}),
      confirm: async () => true,
      select: async () => {
        throw new Error("unexpected select");
      },
    };
    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-default-confirm",
        ...(await sourceFixture("@lando/plugin-default-confirm", "0.1.0")),
        interaction,
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(result.trustSource).toBe("prompt");
  });

  test("prompt-confirmed trust persists to the in-memory store for the current install session", async () => {
    let promptCalls = 0;
    const prompter = {
      confirmTrust: async () => {
        promptCalls += 1;
        return true;
      },
    };
    const trustStore = new Set<string>();
    const first = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-prompt",
        ...(await sourceFixture("@lando/plugin-prompt", "0.1.0")),
        prompter,
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(first.trustSource).toBe("prompt");
    expect(promptCalls).toBe(1);
    expect(trustStore.has("@lando/plugin-prompt")).toBe(true);

    const second = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-prompt",
        ...(await sourceFixture("@lando/plugin-prompt", "0.1.0")),
        prompter,
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(second.trustSource).toBe("session");
    expect(promptCalls).toBe(1);
  });

  test("declining the prompt fails with PluginTrustRequiredError and installs nothing", async () => {
    // Given: the user answers no at the trust prompt
    const prompter = { confirmTrust: async () => false };
    const trustStore = new Set<string>();
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-decline",
        ...(await sourceFixture("@lando/plugin-decline", "0.1.0")),
        prompter,
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    // Then
    const error = failureError(exit);
    expect(error).toBeInstanceOf(PluginTrustRequiredError);
    expect(error).toMatchObject({ plugin: "@lando/plugin-decline", reason: "declined" });
    expect(await exists(join(pluginsRoot, "@lando/plugin-decline", "0.1.0"))).toBe(false);
    expect(trustStore.size).toBe(0);
  });

  test("cancelling the trust prompt fails with InteractionCancelledError and installs nothing", async () => {
    // Given: the user cancels the trust prompt (Ctrl+C or EOF)
    const interaction: InteractionPrompter = {
      promptAll: async () => ({}),
      confirm: async () => {
        throw new InteractionCancelledError({
          message: "Prompt cancelled.",
          promptName: "trust",
          remediation: "Re-run the command when ready.",
        });
      },
      select: async () => {
        throw new Error("unexpected select");
      },
    };
    const trustStore = new Set<string>();
    // When
    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-cancel",
        ...(await sourceFixture("@lando/plugin-cancel", "0.1.0")),
        interaction,
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    // Then
    expect(failureError(exit)).toBeInstanceOf(InteractionCancelledError);
    expect(await exists(join(pluginsRoot, "@lando/plugin-cancel", "0.1.0"))).toBe(false);
    expect(trustStore.size).toBe(0);
  });

  test("uses a fresh trust store per install", async () => {
    let promptCalls = 0;
    const prompter = {
      confirmTrust: async () => {
        promptCalls += 1;
        return true;
      },
    };

    const result = await Effect.runPromise(
      pluginAdd({
        spec: "@lando/plugin-isolation",
        ...(await sourceFixture("@lando/plugin-isolation", "0.0.1")),
        prompter,
        trustStore: new Set<string>(),
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
    );
    expect(result.trustSource).toBe("prompt");
    expect(promptCalls).toBe(1);
  });

  test("reports registry acquisition failure without a fictitious Bun status or residual trust", async () => {
    const trustStore = new Set<string>();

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
        trustStore,
      }).pipe(Effect.provide(pluginAddLayer(userDataRoot))),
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
    expect(trustStore.has("@lando/plugin-fail")).toBe(false);
    expect(await exists(join(pluginsRoot, "node_modules", "@lando/plugin-fail"))).toBe(false);
  });

  test("maps trusted postinstall nonzero exit to its package stage and cleans staging", async () => {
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
    const trustStore = new Set<string>();

    const exit = await Effect.runPromiseExit(
      pluginAdd({
        spec: "@lando/plugin-postinstall",
        trust: true,
        npmRegistry: clientFor(packumentFor("@lando/plugin-postinstall", bytes), bytes),
        trustStore,
      }).pipe(
        Effect.provideService(
          ProcessRunner,
          processRunnerFor(() => Effect.succeed({ exitCode: 3 })),
        ),
        Effect.provide(pluginAddLayer(userDataRoot)),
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
    expect(trustStore.has("@lando/plugin-postinstall")).toBe(false);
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
          trustStore: new Set<string>(),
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
        trustStore: new Set<string>(),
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
          trustStore: new Set<string>(),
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
    const prompt = "Trust this plugin for the current Lando session?";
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
      expect(output).toContain(`Plugin ${name}@${version} will run as TRUSTED HOST CODE`);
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
        await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await expect(stat(join(userDataRoot, "template-runs"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      proc.terminal?.close();
      if (proc.exitCode === null) proc.kill("SIGKILL");
      await proc.exited;
    }
  },
  30_000,
);
