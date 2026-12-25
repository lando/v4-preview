import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CertificateAuthority,
  ConfigService,
  Downloader,
  EventService,
  FileSyncEngine,
  GlobalAppService,
  InteractionService,
  type InteractionServiceShape,
  PrivilegeService,
  RouterService,
  RuntimeProviderRegistry,
  SshService,
} from "@lando/core/services";
import { TestRuntimeProvider, makeTestDownloader, makeTestInteractionService } from "@lando/core/testing";
import { inspectShellenvBlocks } from "@lando/engine/host/shell-profile";
import { CertificateAuthorityResolver } from "@lando/engine/plugins/certificate-authority-resolver";
import { hostProviderId } from "@lando/engine/providers/host-provider";
import * as LandoConfigService from "@lando/engine/services/config";
import { GlobalConfigSources } from "@lando/engine/services/config";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport";
import { layerWith as httpClientLayerWith } from "@lando/http-client/live";
import { NetworkTrust, type ResolvedNetworkTrust } from "@lando/http-client/network-trust";
import { makeLandoPaths } from "@lando/paths";
import {
  makeRuntimeProvider,
  manifest as providerLandoManifest,
  providerStatePath,
} from "@lando/provider-lando";
import {
  AmbiguousCertificateAuthoritiesError,
  AppPlacementError,
  HttpTrustError,
  InteractionCancelledError,
  InteractionUnavailableError,
  PrivilegeCredentialsRequiredError,
  ProviderUnavailableError,
  ProxySetupError,
  SshError,
} from "@lando/sdk/errors";
import { MessageWarnEvent } from "@lando/sdk/events";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppPlanBase,
  GlobalConfig,
  HostChangeId,
  ProviderId,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { type CaSetupOptions, FileSystem, type HostChangeProposal, PathsService } from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  makeAppPlanFixture,
  makeTestCertificateAuthority,
  makeTestPrivilegeService,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
  makeTestSshService,
  testCaPem,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, type Context, Effect, Exit, Layer, Schema, Stream } from "effect";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { removeFixtureRoot } from "../../../scripts/test-fixture-cleanup.ts";
import { buildBugReport, renderPlainBugReport } from "../../src/cli/bug-report.ts";
import { BUILT_IN_COMMAND_META_BY_ID } from "../../src/cli/built-in-command-meta.ts";
import { validateUnknownCliFlags } from "../../src/cli/command-input.ts";
import { metaUninstallSpec } from "../../src/cli/command-specs/meta-basic.ts";
import {
  RootOwnedLandoFilesError,
  SetupResultSchema,
  SetupStepFailedError,
  ShellProfileIntegrationError,
  maybeSelectSetupProvider,
  setupSpec,
} from "../../src/cli/command-specs/meta-setup.ts";
import type { SetupResult } from "../../src/cli/commands/setup/setup-inputs.ts";
import { systemRuntimeUnavailableError } from "../../src/cli/commands/setup/setup-provider-selection.ts";
import { caInjectionNote } from "../../src/cli/commands/setup/setup-summary.ts";
import {
  type ResolvedSetupNetworkTrust,
  SetupNetworkTrustError,
  classifySetupNetworkFailure,
  defaultSetupNetworkTrustProbe,
} from "../../src/cli/commands/setup-network-trust.ts";
import { readSetupReadiness } from "../../src/cli/commands/setup-readiness.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/run.ts";
import { resolveTopLevelAliases } from "../../src/cli/spec/command-spec.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context.ts";
import { compileCliTo } from "../_support/compiled-cli.ts";
import { renderedText } from "../_support/rendered-text.ts";
import { buildRuntimeTarGz, nativeInitHelperFixture } from "../_support/runtime-bundle.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";
import { stubContainerHelperDir } from "../build/fixtures/container-helper-stubs.ts";

const makeConfigService = (
  overrides: Partial<typeof GlobalConfig.Encoded> = {},
): Context.Service.Shape<typeof ConfigService> => {
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    defaultProviderId: ProviderId.make("lando"),
    telemetry: { enabled: false },
    ...overrides,
  });
  const load = Effect.succeed(config);
  return ConfigService.of({ load, get: (key) => Effect.map(load, (c) => c[key]) });
};

const okProbeFetch = ((_input: string | URL | Request, init?: unknown) => {
  void init;
  return Promise.resolve(new Response(null, { status: 204 }));
}) as unknown as typeof fetch;

const testDownloader = Effect.runSync(makeTestDownloader());
const testInteraction = makeTestInteractionService({ answers: { provider: "lando" } });

const buildSetupLayers = (
  registry: Context.Service.Shape<typeof RuntimeProviderRegistry>,
  configOverrides: Partial<typeof GlobalConfig.Encoded> = {},
  httpFetch: typeof fetch = okProbeFetch,
) =>
  Layer.mergeAll(
    Layer.succeed(GlobalConfigSources, { env: { ...process.env }, sources: { user: false, env: true } }),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(PathsService, makeLandoPaths()),
    BunFileSystem.layer,
    Layer.succeed(ConfigService, ConfigService.of(makeConfigService(configOverrides))),
    Layer.succeed(Downloader, Downloader.of(testDownloader.service)),
    Layer.succeed(InteractionService, InteractionService.of(testInteraction.service)),
    httpClientLayerWith({ fetch: httpFetch }),
  );

const testRuntimeProviderRegistry = makeTestRuntimeProviderRegistry({
  list: Effect.succeed([ProviderId.make("lando")]),
});

const buildSetupLayersWithHostIntegrations = (
  registry: Context.Service.Shape<typeof RuntimeProviderRegistry>,
  services: {
    readonly ca: Context.Service.Shape<typeof CertificateAuthority>;
    readonly proxy: Context.Service.Shape<typeof RouterService>;
    readonly ssh: Context.Service.Shape<typeof SshService>;
    readonly fileSync: Context.Service.Shape<typeof FileSyncEngine>;
  },
  configOverrides: Partial<typeof GlobalConfig.Encoded> = {},
) =>
  Layer.mergeAll(
    buildSetupLayers(registry, configOverrides),
    Layer.succeed(CertificateAuthority, CertificateAuthority.of(services.ca)),
    Layer.succeed(RouterService, RouterService.of(services.proxy)),
    Layer.succeed(SshService, SshService.of(services.ssh)),
    FileSyncResolver.layerWithEngine(FileSyncEngine.of(services.fileSync), {
      platform: ["linux", "darwin", "win32"],
    }),
  );

const buildSetupLayersWithPrivilege = (
  registry: Context.Service.Shape<typeof RuntimeProviderRegistry>,
  privilege: Context.Service.Shape<typeof PrivilegeService>,
  configOverrides: Partial<typeof GlobalConfig.Encoded> = {},
) =>
  Layer.mergeAll(
    buildSetupLayers(registry, configOverrides),
    Layer.succeed(PrivilegeService, PrivilegeService.of(privilege)),
  );

/** The test process env with the shell profile setup writes pointed at `profile`. */
const applied = (result: SetupResult): Extract<SetupResult, { readonly dryRun: false }> => {
  if (result.dryRun) throw new Error("expected setup to apply, not plan");
  return result;
};

const uidmapProposal = (): HostChangeProposal => ({
  change: {
    id: HostChangeId.make("provider-lando:install-uidmap"),
    owner: "@lando/provider-lando",
    stage: "provider",
    summary: "Install the uidmap package",
    reason: "Rootless Podman needs uidmap helpers.",
    consent: "standard",
    persistent: false,
    requirement: "required",
    steps: [
      {
        id: "install",
        summary: "Install uidmap",
        argv: ["/usr/bin/apt-get", "install", "uidmap"],
        privileged: true,
        when: "always",
      },
    ],
    undo: { _tag: "manual", detail: "uidmap is a shared package." },
  },
  apply: (steps) => steps.run("install").pipe(Effect.as({ changed: true })),
});

const profileEnv = (profile: string) => ({ ...process.env, LANDO_SHELL_PROFILE: profile });

const coreRoot = resolve(import.meta.dirname, "../..");
const sourceCliPath = resolve(coreRoot, "bin/lando.ts");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = async (
  cmd: Array<string>,
  cwd = coreRoot,
  env: Readonly<Record<string, string>> = {},
): Promise<RunResult> => {
  const proc = Bun.spawn({ cmd, cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const stripAnsi = (value: string): string => {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 27 && value[index + 1] === "[") {
      index += 2;
      while (index < value.length && value[index] !== "m") index += 1;
      continue;
    }
    output += value[index];
  }
  return output;
};

const normalizeSetupFailure = (stderr: string): string =>
  stripAnsi(stderr)
    .split("\n")
    .map((line) => line.trim().replace(/^.*Error: /u, ""))
    .filter((line) => line.includes("Podman") || line.includes("Install Podman"))
    .join("\n");

const fileSyncSatisfiedLine = "file-sync: already satisfied (ordinary bind mounts)";
const setupReadinessPath = (userDataRoot: string): string => join(userDataRoot, "setup", "readiness.json");

const setupCompleteOutput = (providerId: string, installDir = "/opt/lando"): string =>
  `setup complete: Lando runtime (${providerId})\n${fileSyncSatisfiedLine}\nLANDO_INSTALL_DIR="${installDir}"`;

describe("meta:setup command", () => {
  const originalNetworkEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    http_proxy: process.env.http_proxy,
    https_proxy: process.env.https_proxy,
    no_proxy: process.env.no_proxy,
    LANDO_NETWORK_CA_CERTS: process.env.LANDO_NETWORK_CA_CERTS,
  };

  // Each test gets its own shell profile, as one user with one data root has; a shared one would
  // hold an earlier test's block for another data root.
  const sharedShellProfile = process.env.LANDO_SHELL_PROFILE;
  let shellProfileDir: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(originalNetworkEnv)) Reflect.deleteProperty(process.env, key);
    shellProfileDir = mkdtempSync(join(tmpdir(), "lando-setup-test-profile-"));
    process.env.LANDO_SHELL_PROFILE = join(shellProfileDir, "profile");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalNetworkEnv)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    if (sharedShellProfile === undefined) Reflect.deleteProperty(process.env, "LANDO_SHELL_PROFILE");
    else process.env.LANDO_SHELL_PROFILE = sharedShellProfile;
    if (shellProfileDir !== undefined) rmSync(shellProfileDir, { recursive: true, force: true });
  });

  test("is registered at the provider bootstrap level with the top-level setup alias", () => {
    expect(setupSpec.bootstrap).toBe("provider");
    expect(BUILT_IN_COMMAND_META_BY_ID["meta:setup"]?.bootstrap).toBe("provider");
    expect(resolveTopLevelAliases(setupSpec)).toContain("setup");
    expect(setupSpec.summary).toContain("CA, router");
    expect(setupSpec.description).toContain("CA, router");
    expect(Object.keys(setupSpec.flags ?? {})).toContain("skip-proxy");
  });

  test("publishes CA injection as a boolean condition and no certificate count", () => {
    const machineResult = {
      dryRun: false as const,
      providerId: "lando",
      installDir: "/opt/lando",
      fileSyncStatus: "satisfied" as const,
      networkCaInjectionConfigured: true,
      hostChanges: [],
    };

    const decoded = Schema.decodeUnknownSync(SetupResultSchema)(machineResult);
    const encoded = Schema.encodeSync(SetupResultSchema)(decoded);

    expect(encoded).toEqual(machineResult);
    expect(Object.keys(encoded).sort()).toEqual([
      "dryRun",
      "fileSyncStatus",
      "hostChanges",
      "installDir",
      "networkCaInjectionConfigured",
      "providerId",
    ]);
    expect(() =>
      Schema.decodeUnknownSync(SetupResultSchema)(
        { ...machineResult, injectedCaCount: 2 },
        { onExcessProperty: "error" },
      ),
    ).toThrow();
  });

  test("exposes provider-contributed setup.flags in metadata and compiled parsing", () => {
    expect(providerLandoManifest.contributes?.setup?.flags).toContainEqual({
      name: "runtime-bundle-url",
      description: "Override the Lando-managed runtime bundle URL for setup.",
      type: "option",
    });
    expect(Object.keys(setupSpec.flags ?? {})).toContain("runtime-bundle-url");

    const input = compiledCommandInputFromArgv("meta:setup", [
      "--runtime-bundle-url",
      "https://example.invalid/lando-runtime.zip",
    ]);

    expect(input.flags["runtime-bundle-url"]).toBe("https://example.invalid/lando-runtime.zip");
  });

  test("accepts --yes and --no-interactive without changing the guided setup default", async () => {
    let setupCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () =>
        Effect.sync(() => {
          setupCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    expect(Object.keys(setupSpec.flags ?? {})).toContain("no-interactive");
    expect(BUILT_IN_COMMAND_META_BY_ID["meta:setup"]?.flags?.["no-interactive"]?.type).toBe("boolean");
    const input = compiledCommandInputFromArgv("meta:setup", ["--yes", "--no-interactive"]);
    expect(input.flags.yes).toBe(true);
    expect(input.flags["no-interactive"]).toBe(true);

    const result = await Effect.runPromise(
      setupSpec
        .run({ installDir: "/opt/lando", flags: input.flags })
        .pipe(Effect.provide(buildSetupLayers(registry))),
    );

    expect(setupCalls).toBe(1);
    expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("lando"));
  });

  test("does not apply provider setup before unattended consent is granted", async () => {
    let applyCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      planHostChanges: () => Effect.succeed([uidmapProposal()]),
      setup: () =>
        Effect.sync(() => {
          applyCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    const exit = await Effect.runPromiseExit(
      setupSpec
        .run({ installDir: "/opt/lando", flags: { "no-interactive": true } })
        .pipe(Effect.provide(buildSetupLayers(registry))),
    );

    expect(exit._tag).toBe("Failure");
    expect(applyCalls).toBe(0);
  });

  test("rejects missing administrator credentials after consent and before any host change", async () => {
    // Given: an approved privileged plan in a run that cannot ask for a password.
    let applyCalls = 0;
    const order: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      planHostChanges: () => Effect.succeed([uidmapProposal()]),
      setup: () =>
        Effect.sync(() => {
          applyCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });
    const denied = new PrivilegeCredentialsRequiredError({
      purpose: "install the uidmap package",
      message: "this run cannot ask for a password",
      remediation: "Run `sudo -v`, or set `SUDO_ASKPASS`.",
    });
    const privilege = makeTestPrivilegeService({
      elevate: () => Effect.die("no privileged command may run"),
      open: (purpose: string) =>
        Effect.sync(() => void order.push(`credentials: ${purpose}`)).pipe(
          Effect.andThen(Effect.fail(denied)),
        ),
    });

    // When
    const exit = await Effect.runPromiseExit(
      setupSpec
        .run({ installDir: "/opt/lando", flags: { yes: true, "no-interactive": true } })
        .pipe(Effect.provide(buildSetupLayersWithPrivilege(registry, privilege))),
    );

    // Then: the same tagged error is the failure, and the provider applied nothing.
    const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
    expect(failure?._tag === "Some" ? failure.value : undefined).toBe(denied);
    expect(order).toEqual(["credentials: install the uidmap package"]);
    expect(applyCalls).toBe(0);
  });

  test("refuses to run when Lando's roots hold root-owned files, naming a per-path fix", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-root-owned-"));
    const uid = process.getuid?.() ?? 1000;
    const fileSystem = FileSystem.of({
      ...Effect.runSync(
        Effect.gen(function* () {
          return yield* FileSystem;
        }).pipe(Effect.provide(BunFileSystem.layer)),
      ),
      lstat: (path) =>
        Effect.succeed({
          size: 0,
          mtimeMs: 0,
          isFile: false,
          isDirectory: true,
          uid: path === join(userDataRoot, "setup") ? 0 : uid,
        }),
      readDir: (path) => Effect.succeed(path === userDataRoot ? ["setup"] : []),
    });
    let applyCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () => Effect.sync(() => void applyCalls++),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });
    try {
      const exit = await Effect.runPromiseExit(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          // Closer than the shared layers, so these win.
          Effect.provideService(PathsService, makeLandoPaths({ userDataRoot })),
          Effect.provideService(FileSystem, fileSystem),
          Effect.provide(buildSetupLayers(registry, { userDataRoot })),
        ),
      );

      const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
      const error = failure?._tag === "Some" ? failure.value : undefined;
      expect(error).toBeInstanceOf(RootOwnedLandoFilesError);
      if (!(error instanceof RootOwnedLandoFilesError)) return;
      expect(error.paths).toEqual([join(userDataRoot, "setup")]);
      // One command per top-most root-owned path, as its last line.
      const gid = process.getgid?.() ?? 1000;
      expect(error.remediation.split("\n").slice(1)).toEqual([
        `sudo chown -R ${uid}:${gid} '${join(userDataRoot, "setup")}'`,
      ]);
      expect(applyCalls).toBe(0);
      expect(existsSync(setupReadinessPath(userDataRoot))).toBe(false);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  describe.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "giving root-owned files back",
    () => {
      /**
       * A real data root under a directory the user owns, where `setup` reports root ownership until
       * the walker (run through the session) "gives it back", optionally leaving one path behind.
       */
      const fixture = async (
        options: {
          readonly leftover?: boolean;
          /** A root-owned hard link beside the repairable directory. */
          readonly hardLink?: boolean;
          readonly report?: (userDataRoot: string) => string;
        } = {},
      ) => {
        const base = await realpath(await mkdtemp(join(tmpdir(), "lando-setup-repair-")));
        await chmod(base, 0o700);
        const userDataRoot = join(base, "data");
        for (const directory of [userDataRoot, join(userDataRoot, "setup")]) {
          await mkdir(directory);
          await chmod(directory, 0o755);
        }
        const rootOwned = new Set([join(userDataRoot, "setup")]);
        const hardLink = join(userDataRoot, "linked");
        if (options.hardLink === true) await writeFile(hardLink, "");
        const real = Effect.runSync(
          Effect.gen(function* () {
            return yield* FileSystem;
          }).pipe(Effect.provide(BunFileSystem.layer)),
        );
        const fileSystem = FileSystem.of({
          ...real,
          lstat: (path) =>
            Effect.map(real.lstat(path), (stat) => {
              if (options.hardLink === true && path === hardLink) return { ...stat, uid: 0, nlink: 2 };
              if (rootOwned.has(path)) return { ...stat, uid: 0 };
              // The planner checks every directory from `/` down to a root. The fixture owns `base`
              // and below; the directories above it are the host's ($TMPDIR and its parents, which
              // may be writable by a group), so setup sees them as on a stock host.
              return path === "/" || base.startsWith(`${path}/`)
                ? { ...stat, uid: 0, mode: (stat.mode ?? 0) & ~0o022 }
                : stat;
            }),
        });
        const order: string[] = [];
        const elevated: ReadonlyArray<string>[] = [];
        const privilege = makeTestPrivilegeService({
          elevate: (argv) =>
            Effect.sync(() => {
              elevated.push([...argv]);
              order.push("repair");
              if (!options.leftover) rootOwned.clear();
              const report = options.report?.(userDataRoot) ?? '{"changed":1,"skipped":[],"incomplete":[]}';
              return { exitCode: 0, stdout: `${report}\n`, stderr: "" };
            }),
        });
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.sync(() => void order.push("provider")),
        };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("lando")]),
          select: () => Effect.succeed(provider),
        });
        const run = (flags: Readonly<Record<string, unknown>>) =>
          Effect.runPromiseExit(
            setupSpec
              .run({
                installDir: "/opt/lando",
                flags: {
                  "skip-proxy": true,
                  "skip-install-ca": true,
                  "skip-shell-integration": true,
                  ...flags,
                },
              })
              .pipe(
                Effect.provideService(PathsService, makeLandoPaths({ userDataRoot })),
                Effect.provideService(FileSystem, fileSystem),
                Effect.provide(buildSetupLayersWithPrivilege(registry, privilege, { userDataRoot })),
              ),
          );
        return { base, userDataRoot, hardLink, run, order, elevated };
      };

      test("a hard link stops setup at planning with only its own command, before asking or changing anything", async () => {
        const { base, hardLink, run, order, elevated } = await fixture({ hardLink: true });
        try {
          for (const flags of [{ "dry-run": true }, { yes: true, "no-interactive": true }]) {
            const exit = await run(flags);

            const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
            const error = failure?._tag === "Some" ? failure.value : undefined;
            expect(error).toBeInstanceOf(RootOwnedLandoFilesError);
            if (!(error instanceof RootOwnedLandoFilesError)) return;
            expect(error.paths).toEqual([hardLink]);
            expect(error.remediation).toContain(`\`rm -f '${hardLink}'\``);
            expect(error.remediation).not.toContain("chown");
          }
          expect(order).toEqual([]);
          expect(elevated).toEqual([]);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      });

      test("what the walker leaves on purpose stops setup with its command before later stages", async () => {
        const left = (root: string) => join(root, "setup", "linked");
        const { base, userDataRoot, run, order } = await fixture({
          report: (root) =>
            `{"changed":1,"skipped":[{"path":"${left(root)}","reason":"hard-link"}],"incomplete":[]}`,
        });
        try {
          const exit = await run({ yes: true, "no-interactive": true });

          const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
          const error = failure?._tag === "Some" ? failure.value : undefined;
          expect(error).toBeInstanceOf(RootOwnedLandoFilesError);
          if (!(error instanceof RootOwnedLandoFilesError)) return;
          expect(error.paths).toEqual([left(userDataRoot)]);
          expect(error.message).toContain("Lando gave back what it safely could");
          expect(error.remediation).toContain(`\`rm -f '${left(userDataRoot)}'\``);
          expect(order).toEqual(["repair"]);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      });

      test("the dry run lists the repair first, with the exact walker command", async () => {
        const { base, userDataRoot, run, elevated } = await fixture();
        try {
          const exit = await run({ "dry-run": true });

          if (!Exit.isSuccess(exit) || !exit.value.dryRun) throw new Error("expected a plan");
          const [first] = exit.value.changes;
          expect(String(first?.change.id)).toBe("core:repair-root-ownership");
          expect(first?.change.steps[0]?.argv).toContain("__internal:repair-root-ownership");
          expect(first?.change.steps[0]?.argv).toContain(join(userDataRoot, "setup"));
          expect(elevated).toEqual([]);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      });

      test("--yes gives them back before anything writes the roots, then runs the rest of setup", async () => {
        const { base, userDataRoot, run, order, elevated } = await fixture();
        try {
          const exit = await run({ yes: true, "no-interactive": true });

          if (!Exit.isSuccess(exit)) throw new Error(`expected setup to finish: ${Cause.pretty(exit.cause)}`);
          expect(order).toEqual(["repair", "provider"]);
          expect(elevated[0]).toContain("__internal:repair-root-ownership");
          expect(
            applied(exit.value).hostChanges.map(({ id, outcome }) => [String(id), outcome]),
          ).toContainEqual(["core:repair-root-ownership", "applied"]);
          expect(existsSync(setupReadinessPath(userDataRoot))).toBe(true);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      });

      test("files still root-owned after the repair stop setup with their commands", async () => {
        const { base, userDataRoot, run, order } = await fixture({ leftover: true });
        try {
          const exit = await run({ yes: true, "no-interactive": true });

          const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
          const error = failure?._tag === "Some" ? failure.value : undefined;
          expect(error).toBeInstanceOf(RootOwnedLandoFilesError);
          if (!(error instanceof RootOwnedLandoFilesError)) return;
          expect(error.paths).toEqual([join(userDataRoot, "setup")]);
          expect(error.message).toContain("Lando gave back what it safely could");
          expect(order).toEqual(["repair"]);
        } finally {
          await rm(base, { recursive: true, force: true });
        }
      });
    },
  );

  test("passes runtime-bundle-url through to provider setup", async () => {
    const setupOptions: Array<{ readonly force: boolean; readonly runtimeBundleUrl?: string }> = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: (options: { readonly force: boolean; readonly runtimeBundleUrl?: string }) =>
        Effect.sync(() => {
          setupOptions.push(options);
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          flags: { "runtime-bundle-url": "https://example.invalid/lando-runtime.zip" },
        })
        .pipe(
          Effect.provide(
            buildSetupLayers(registry, {
              network: {
                proxy: { https: "http://proxy.example:8080", noProxy: [] },
                ca: { certs: [], trustHost: true },
              },
            }),
          ),
        ),
    );

    expect(setupOptions).toEqual([
      expect.objectContaining({
        force: false,
        runtimeBundleUrl: "https://example.invalid/lando-runtime.zip",
        network: expect.objectContaining({ ca: expect.objectContaining({ certs: [] }) }),
      }),
    ]);
  });

  test("reports the selected provider's advisories before its setup runs", async () => {
    const advisory = {
      code: "LANDO_DOCKER_PLAINTEXT_ENDPOINT",
      message: "Lando reaches the Docker engine at tcp://engine.example:2375 over unencrypted TCP.",
      remediation: "Set DOCKER_HOST to a local socket.",
      context: { endpoint: "tcp://engine.example:2375", source: "DOCKER_HOST" },
    };
    const order: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "docker",
      advisories: [advisory],
      setup: () => Effect.sync(() => void order.push("setup")),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("docker")]),
      select: () => Effect.succeed(provider),
    });
    const warnings: MessageWarnEvent[] = [];
    const events = EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          if (!Schema.is(MessageWarnEvent)(event)) return;
          warnings.push(event);
          order.push(event.code ?? "uncoded");
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("unused subscription queue"),
      waitFor: () => Effect.die("unused event wait"),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.die("unused event wait"),
      query: () => Effect.succeed([]),
    });

    await Effect.runPromise(
      setupSpec
        .run({ installDir: "/opt/lando" })
        .pipe(Effect.provide(buildSetupLayers(registry)), Effect.provideService(EventService, events)),
    );

    expect(warnings.filter((warning) => warning.code === advisory.code)).toEqual([
      expect.objectContaining({
        body: advisory.message,
        remediation: advisory.remediation,
        context: advisory.context,
      }),
    ]);
    expect(order.filter((step) => step === "setup" || step === advisory.code)).toEqual([
      advisory.code,
      "setup",
    ]);
  });

  test("delivers contributed setup flag values to the provider setup handler via setupFlags", async () => {
    const setupOptions: Array<{ readonly setupFlags?: Readonly<Record<string, unknown>> }> = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: (options: { readonly setupFlags?: Readonly<Record<string, unknown>> }) =>
        Effect.sync(() => {
          setupOptions.push(options);
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          flags: { "runtime-bundle-url": "https://example.invalid/lando-runtime.zip" },
        })
        .pipe(Effect.provide(buildSetupLayers(registry))),
    );

    expect(setupOptions[0]?.setupFlags).toEqual({
      "runtime-bundle-url": "https://example.invalid/lando-runtime.zip",
    });
  });

  test("provides resolved network trust to the provider setup fiber so downloads honor proxy/CA", async () => {
    const observed: Array<ResolvedNetworkTrust | undefined> = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: Effect.fnUntraced(function* () {
        const trust = yield* Effect.serviceOption(NetworkTrust);
        observed.push(trust._tag === "Some" ? trust.value : undefined);
      }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          flags: {},
        })
        .pipe(
          Effect.provide(
            buildSetupLayers(registry, {
              network: {
                proxy: { https: "http://proxy.example:8080", noProxy: [] },
                ca: { certs: [], trustHost: true },
              },
            }),
          ),
        ),
    );

    expect(observed).toEqual([
      { proxy: { https: "http://proxy.example:8080", noProxy: [] }, caPems: [], trustHost: true },
    ]);
  });

  test("runs provider, CA, router, shell integration, and file sync in deterministic order", async () => {
    const calls: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        bindMountPerformance: "slow" as const,
        fileSyncTargets: "prepared-volume" as const,
      },
      setup: () =>
        Effect.sync(() => {
          calls.push("provider");
        }),
    };
    const ca = {
      ...makeTestCertificateAuthority(),
      setup: () =>
        Effect.sync(() => {
          calls.push("ca");
          return { trustStores: [] };
        }),
    };
    const proxy = {
      ...makeTestRouterService(),
      setup: () =>
        Effect.sync(() => {
          calls.push("proxy");
        }),
    };
    const ssh = {
      ...makeTestSshService(),
      setup: () =>
        Effect.sync(() => {
          calls.push("shell");
        }),
    };
    const fileSync = {
      ...TestFileSyncEngine,
      setup: () =>
        Effect.sync(() => {
          calls.push("file-sync");
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec
        .run({ installDir: "/opt/lando" })
        .pipe(Effect.provide(buildSetupLayersWithHostIntegrations(registry, { ca, proxy, ssh, fileSync }))),
    );

    expect(calls).toEqual(["provider", "ca", "proxy", "shell", "file-sync"]);
  });

  test("returns and renders every trust store the certificate authority reports", async () => {
    // Given: setup trusted the system store and left Homebrew's bundle untrusted
    const trustStores = [
      {
        id: "system",
        name: "System trust store",
        location: "/etc/ssl/cert.pem",
        state: "trusted",
        changed: true,
      },
      {
        id: "homebrew",
        name: "Homebrew CA bundle",
        location: "/opt/homebrew/etc/ca-certificates/cert.pem",
        state: "untrusted",
        reason: "refresh-failed",
        remediation: "Fix the Homebrew error, then run `lando setup` again.",
        changed: false,
      },
    ] as const;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
      setup: () => Effect.void,
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });
    const ca = { ...makeTestCertificateAuthority(), setup: () => Effect.succeed({ trustStores }) };

    // When
    const result = await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(
          buildSetupLayersWithHostIntegrations(registry, {
            ca,
            proxy: makeTestRouterService(),
            ssh: makeTestSshService(),
            fileSync: TestFileSyncEngine,
          }),
        ),
      ),
    );

    // Then
    expect(applied(result).trustStores).toEqual(trustStores);
    expect(Schema.is(SetupResultSchema)(result)).toBe(true);
    expect(
      renderedText(setupSpec.render?.(result))
        ?.split("\n")
        .filter((line) => line.startsWith("trust:")),
    ).toEqual([
      "trust: System trust store (/etc/ssl/cert.pem): trusted (updated)",
      "trust: Homebrew CA bundle (/opt/homebrew/etc/ca-certificates/cert.pem): untrusted",
    ]);
    const decorated =
      setupSpec.render?.(result, undefined, {
        mode: "lando",
        format: "text",
        columns: 160,
        isTTY: true,
        colorMode: "never",
      }) ?? "";
    expect(decorated).toContain("trust");
    expect(decorated).toContain("/opt/homebrew/etc/ca-certificates/cert.pem");
    expect(decorated).toContain("Fix the Homebrew error, then run `lando setup` again.");
    expect(decorated).toContain("untrusted");
  });

  test("writes already-satisfied evidence for every completed setup step", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly evidence?: string;
        }>;
      };

      expect(setupSpec.render?.(result)).toContain(fileSyncSatisfiedLine);
      expect(readiness.status).toBe("ready");
      expect(readiness.steps.map((step) => [step.id, step.status])).toEqual([
        ["provider", "satisfied"],
        ["ca", "satisfied"],
        ["proxy", "satisfied"],
        ["shell", "satisfied"],
        ["file-sync", "satisfied"],
      ]);
      expect(
        readiness.steps.every((step) => typeof step.evidence === "string" && step.evidence.length > 0),
      ).toBe(true);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test.each(["lando", "docker", "podman"])(
    "continues setup with unavailable SSH readiness when the %s sidecar fails",
    async (providerId) => {
      // Given a sidecar setup failure on an otherwise available provider.
      const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-ssh-unavailable-"));
      const calls: string[] = [];
      const warnings: MessageWarnEvent[] = [];
      const rootMessage = "statfs /home/test/.ssh: no such file or directory";
      const message = `SSH agent sidecar could not start: ${rootMessage}`;
      const provider = {
        ...TestRuntimeProvider,
        id: providerId,
        capabilities: {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow" as const,
          fileSyncTargets: "prepared-volume" as const,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make(providerId)]),
        select: () => Effect.succeed(provider),
      });
      const events = EventService.of({
        publish: (event) =>
          Effect.sync(() => {
            if (Schema.is(MessageWarnEvent)(event)) warnings.push(event);
          }),
        subscribe: () => Stream.empty,
        subscribeQueue: Effect.die("unused subscription queue"),
        waitFor: () => Effect.die("unused event wait"),
        subscribeWithHistory: () => Effect.never,
        waitForAny: () => Effect.die("unused event wait"),
        query: () => Effect.succeed([]),
      });
      try {
        // When setup runs through its command surface.
        const exit = await Effect.runPromiseExit(
          setupSpec.run({ installDir: "/opt/lando", flags: { provider: providerId } }).pipe(
            Effect.provide(
              buildSetupLayersWithHostIntegrations(
                registry,
                {
                  ca: makeTestCertificateAuthority(),
                  proxy: makeTestRouterService(),
                  ssh: {
                    ...makeTestSshService(),
                    setup: () =>
                      Effect.fail(
                        new SshError({
                          sshId: "sidecar",
                          message: `${message} HTTP_PROXY_PASSWORD=super-secret`,
                          remediation:
                            "Repair the `sidecar` SSH service (agent socket, plugin install, or sidecar), then re-run.",
                        }),
                      ),
                  },
                  fileSync: {
                    ...TestFileSyncEngine,
                    setup: () =>
                      Effect.sync(() => {
                        calls.push("file-sync");
                      }),
                  },
                },
                { userDataRoot },
              ),
            ),
            Effect.provideService(EventService, events),
          ),
        );
        const readiness = await Effect.runPromise(readSetupReadiness(userDataRoot));
        // Then setup succeeds, retains actionable redacted evidence, and runs later steps.
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(calls).toEqual(["file-sync"]);
        expect(readiness?.status).toBe("failed");
        const shell = readiness?.steps.find((step) => step.id === "shell");
        expect(shell?.status).toBe("unavailable");
        expect(shell?.evidence).toContain(message);
        expect(shell?.evidence).toContain("[redacted]");
        expect(shell?.evidence).not.toContain("super-secret");
        expect(await readFile(setupReadinessPath(userDataRoot), "utf-8")).not.toContain("super-secret");
        const setupCommand = providerId === "lando" ? "lando setup" : `lando setup --provider=${providerId}`;
        expect(shell?.remediation).toBe(
          `Apps still start without SSH agent forwarding. Fix the cause, then rerun \`${setupCommand}\`.`,
        );
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatchObject({
          code: "LANDO_SSH_AGENT_UNAVAILABLE",
          remediation: shell?.remediation ?? "missing remediation",
          context: { phase: "setup", error: "SshError" },
        });
        expect(warnings[0]?.body).toContain(rootMessage);
        expect(JSON.stringify(warnings[0])).not.toContain("super-secret");
      } finally {
        await rm(userDataRoot, { recursive: true, force: true });
      }
    },
  );

  test("records runtime-service state in setup readiness after provider setup", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-runtime-service-"));
    try {
      const socketPath = join(userDataRoot, "runtime", "run", "podman.sock");
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
        getRuntimeServiceStatus: Effect.succeed({
          running: true,
          socketReachable: true,
          socketPath,
          pid: 2468,
          ownedServiceProcess: true,
        }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly runtimeService?: {
          readonly running: boolean;
          readonly socketPath: string;
          readonly pid?: number;
          readonly runtimeVersion?: string;
        };
      };

      expect(readiness.runtimeService).toEqual({
        running: true,
        socketPath,
        pid: 2468,
        runtimeVersion: "0.0.0-test",
      });
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("preserves runtime-service readiness when provider status is unavailable after setup", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-runtime-service-preserve-"));
    try {
      const readinessPath = setupReadinessPath(userDataRoot);
      const runtimeService = {
        running: true,
        socketPath: join(userDataRoot, "runtime", "run", "podman.sock"),
        pid: 2468,
        runtimeVersion: "0.0.0-test",
      };
      await mkdir(dirname(readinessPath), { recursive: true });
      await writeFile(
        readinessPath,
        `${JSON.stringify(
          {
            status: "ready",
            providerId: "lando",
            updatedAt: new Date(0).toISOString(),
            steps: [],
            runtimeService,
          },
          null,
          2,
        )}\n`,
      );
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      const readiness = JSON.parse(await readFile(readinessPath, "utf-8")) as {
        readonly runtimeService?: typeof runtimeService;
      };

      expect(readiness.runtimeService).toEqual(runtimeService);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("clears stale runtime-service readiness when managed status cannot be refreshed after setup", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-runtime-service-clear-stale-"));
    try {
      const readinessPath = setupReadinessPath(userDataRoot);
      const runtimeService = {
        running: true,
        socketPath: join(userDataRoot, "runtime", "run", "podman.sock"),
        pid: 2468,
        runtimeVersion: "0.0.0-test",
      };
      await mkdir(dirname(readinessPath), { recursive: true });
      await writeFile(
        readinessPath,
        `${JSON.stringify(
          {
            status: "ready",
            providerId: "lando",
            updatedAt: new Date(0).toISOString(),
            steps: [],
            runtimeService,
          },
          null,
          2,
        )}\n`,
      );
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
        getRuntimeServiceStatus: Effect.fail(new Error("status unavailable")),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      const readiness = JSON.parse(await readFile(readinessPath, "utf-8")) as {
        readonly runtimeService?: typeof runtimeService;
      };

      expect(readiness.runtimeService).toBeUndefined();
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("records unavailable evidence when host integration services are absent", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-unavailable-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec
          .run({ installDir: "/opt/lando" })
          .pipe(Effect.provide(buildSetupLayers(registry, { userDataRoot }))),
      );

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly evidence?: string;
          readonly remediation?: string;
        }>;
      };

      expect(readiness.status).toBe("failed");
      expect(readiness.steps.map((step) => [step.id, step.status])).toEqual([
        ["provider", "satisfied"],
        ["ca", "unavailable"],
        ["proxy", "unavailable"],
        ["shell", "unavailable"],
        ["file-sync", "satisfied"],
      ]);
      for (const stepId of ["ca", "proxy", "shell"]) {
        const step = readiness.steps.find((entry) => entry.id === stepId);
        expect(step?.evidence).toContain("not available");
        expect(step?.remediation).toContain(`On ${process.platform}`);
      }
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("records skipped evidence when docker host-integration services are absent from this layer", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-docker-optional-"));
    const confRoot = await mkdtemp(join(tmpdir(), "lando-setup-docker-optional-conf-"));
    const previousConf = process.env.LANDO_USER_CONF_ROOT;
    process.env.LANDO_USER_CONF_ROOT = confRoot;
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "docker",
        isAvailable: Effect.succeed(true),
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando"), ProviderId.make("docker")]),
        select: () => Effect.succeed(provider),
      });

      const result = await Effect.runPromise(
        setupSpec
          .run({ installDir: "/opt/lando", flags: { provider: "docker" } })
          .pipe(Effect.provide(buildSetupLayers(registry, { userDataRoot }))),
      );

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly evidence?: string;
        }>;
      };

      expect(readiness.status).toBe("ready");
      expect(readiness.steps.map((step) => [step.id, step.status])).toEqual([
        ["provider", "satisfied"],
        ["ca", "skipped"],
        ["proxy", "skipped"],
        ["shell", "skipped"],
        ["file-sync", "satisfied"],
      ]);
      for (const stepId of ["ca", "proxy", "shell"]) {
        const step = readiness.steps.find((entry) => entry.id === stepId);
        expect(step?.evidence).toContain("host-integration service is not provided on this layer");
      }
      expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("docker"));
    } finally {
      if (previousConf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
      else process.env.LANDO_USER_CONF_ROOT = previousConf;
      await rm(userDataRoot, { recursive: true, force: true });
      await rm(confRoot, { recursive: true, force: true });
    }
  });

  test("persists partial readiness with redacted remediation when setup is interrupted", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-fail-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const proxy = {
        ...makeTestRouterService(),
        setup: () =>
          Effect.fail(
            new ProxySetupError({
              message: "proxy failed HTTP_PROXY_PASSWORD=super-secret",
              proxyId: "test-proxy",
              remediation: "Rerun `lando setup` once the proxy is reachable.",
            }),
          ),
      };

      const exit = await Effect.runPromiseExit(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy,
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      expect(exit._tag).toBe("Failure");
      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly remediation?: string;
        }>;
      };

      expect(readiness.status).toBe("failed");
      expect(readiness.steps.map((step) => [step.id, step.status])).toEqual([
        ["provider", "satisfied"],
        ["ca", "satisfied"],
        ["proxy", "failed"],
      ]);
      expect(JSON.stringify(readiness)).toContain("[redacted]");
      expect(JSON.stringify(readiness)).not.toContain("super-secret");
      expect(readiness.steps.find((step) => step.id === "proxy")?.remediation).toStartWith(
        "Rerun `lando setup` once the proxy is reachable.",
      );
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("fails with SetupStepFailedError when a recorded failed step does not abort the effect", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-first-failed-step-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const ambiguous = new AmbiguousCertificateAuthoritiesError({
        message: "Multiple certificate authorities are available.",
        candidates: [
          { id: "mkcert", pluginName: "ca-mkcert", source: "a.ts" },
          { id: "other", pluginName: "ca-other", source: "b.ts" },
        ],
        remediation: "Keep a single certificate authority plugin.",
      });

      const exit = await Effect.runPromiseExit(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            Layer.mergeAll(
              buildSetupLayersWithHostIntegrations(
                registry,
                {
                  ca: makeTestCertificateAuthority(),
                  proxy: makeTestRouterService(),
                  ssh: makeTestSshService(),
                  fileSync: TestFileSyncEngine,
                },
                { userDataRoot },
              ),
              Layer.succeed(
                CertificateAuthorityResolver,
                CertificateAuthorityResolver.of({ resolve: Effect.fail(ambiguous) }),
              ),
            ),
          ),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("expected SetupStepFailedError");
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag !== "Some") throw new Error("expected SetupStepFailedError");
      expect(failure.value).toBeInstanceOf(SetupStepFailedError);
      expect((failure.value as SetupStepFailedError).stepId).toBe("ca");
      expect((failure.value as SetupStepFailedError).message).toBe(ambiguous.message);
      expect((failure.value as SetupStepFailedError).remediation).toBe(ambiguous.remediation);

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{ readonly id: string; readonly status: string }>;
      };
      expect(readiness.status).toBe("failed");
      expect(readiness.steps.find((step) => step.id === "ca")?.status).toBe("failed");
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test.each(["env", "flag", "protected"])(
    "setup switches global placement only for a persisted %s selection",
    async (source) => {
      const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-switch-command-"));
      const root = AbsolutePath.make(join(userDataRoot, "global"));
      const globalPlan: AppPlan = makeAppPlanFixture({
        id: AppId.make("global"),
        name: "global",
        slug: "global",
        root,
        identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
        provider: ProviderId.make("podman"),
        services: {},
      });
      const userPlan: AppPlan = makeAppPlanFixture({
        ...globalPlan,
        id: AppId.make("left-behind"),
        root: AbsolutePath.make(join(userDataRoot, "user")),
        identity: { appRoot: AbsolutePath.make(join(userDataRoot, "user")), ownerKey: "user" },
        primaryService: globalPlan.primaryService,
      });
      const calls: string[] = [];
      let globalApplied = true;
      const oldProvider = {
        ...TestRuntimeProvider,
        id: "podman",
        appliedPlans: Effect.succeed([globalPlan, userPlan].map(appliedPlanRecord)),
        list: () => Effect.succeed([]),
        bringDown: () =>
          Effect.sync(() => {
            calls.push("retire");
            globalApplied = false;
            return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando"), ProviderId.make("podman")]),
        appliedPlansFor: () => Effect.succeed(globalApplied ? [appliedPlanRecord(globalPlan)] : []),
        readAppliedPlanStrict: ({ provider }) =>
          provider !== globalPlan.provider || !globalApplied
            ? Effect.succeed(undefined)
            : source === "protected"
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: provider,
                    operation: "applied-state.read",
                    message: "Cannot read previous global receipt.",
                    remediation: "Restore the previous applied receipt.",
                  }),
                )
              : Effect.succeed(appliedPlanRecord(globalPlan)),
        appliedStateInventory: (provider) =>
          Effect.succeed({
            plans: provider === globalPlan.provider ? [globalPlan, userPlan].map(appliedPlanRecord) : [],
            unreadable: [],
          }),
        select: (target?: AppPlanBase | ProviderId) =>
          Effect.succeed(
            (typeof target === "string" ? target : target?.provider) === "podman"
              ? oldProvider
              : {
                  ...TestRuntimeProvider,
                  id: "lando",
                  setup: () =>
                    Effect.sync(() => {
                      calls.push("setup");
                    }),
                },
          ),
      });
      const globalApp = GlobalAppService.of({
        id: "global",
        providerId: Effect.succeed(ProviderId.make("podman")),
        root: Effect.succeed(root),
        paths: Effect.succeed({
          root,
          distLandofile: AbsolutePath.make(join(root, ".lando.dist.yml")),
          userLandofile: AbsolutePath.make(join(root, ".lando.yml")),
        }),
        ensureRoot: Effect.void,
        ensureRunning: () => Effect.succeed([]),
        ensureUserLandofile: Effect.die("unused"),
        regenerateDist: () => Effect.die("unused"),
      });
      try {
        const result = await withEnvVar("LANDO_PROVIDER", "lando", () =>
          Effect.runPromise(
            setupSpec
              .run({ installDir: "/opt/lando", flags: source !== "env" ? { provider: "lando" } : {} })
              .pipe(
                Effect.provideService(GlobalAppService, globalApp),
                Effect.provide(
                  buildSetupLayersWithHostIntegrations(
                    registry,
                    {
                      ca: makeTestCertificateAuthority(),
                      proxy: {
                        ...makeTestRouterService(),
                        setup: () =>
                          Effect.sync(() => {
                            calls.push("router");
                          }),
                      },
                      ssh: makeTestSshService(),
                      fileSync: TestFileSyncEngine,
                    },
                    { userDataRoot },
                  ),
                ),
                Effect.result,
              ),
          ),
        );
        if (source === "protected") {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "ProviderUnavailableError", operation: "applied-state.read" },
          });
          expect(calls).toEqual([]);
          return;
        }
        if (source === "env") {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "AppPlacementError",
              desiredProviderId: "lando",
              realizedProviderId: "podman",
              remediation: expect.stringMatching(/lando setup --provider=lando.*LANDO_PROVIDER/u),
            },
          });
          expect(calls).toEqual([]);
          expect(globalApplied).toBe(true);
          return;
        }
        expect(calls).toEqual(["setup", "retire", "router"]);
        expect(result).toMatchObject({
          _tag: "Success",
          success: {
            providerSwitch: {
              fromProviderId: "podman",
              toProviderId: "lando",
              remainingApps: [{ id: "left-behind" }],
            },
          },
        });
      } finally {
        await rm(userDataRoot, { recursive: true, force: true });
      }
    },
  );

  test("switch report suggests only supported command flags", () => {
    const output =
      renderedText(
        setupSpec.render?.({
          dryRun: false,
          hostChanges: [],
          providerId: "docker",
          installDir: "/opt/lando",
          fileSyncStatus: "satisfied",
          networkCaInjectionConfigured: false,
          providerSwitch: {
            fromProviderId: "lando",
            toProviderId: "docker",
            remainingApps: [{ kind: "user", id: "demo", root: AbsolutePath.make("/apps/demo") }],
          },
        }),
      ) ?? "";
    const commands = [...output.matchAll(/`lando ([^`]+)`/gu)].map((match) => match[1] ?? "");
    expect(commands.length).toBe(2);
    for (const command of commands) {
      const [name, ...argv] = command.split(" ");
      const meta = BUILT_IN_COMMAND_META_BY_ID[`app:${name}`];
      expect(meta).toBeDefined();
      const definitions = meta?.flags ?? {};
      expect(validateUnknownCliFlags(argv, definitions)).toBeUndefined();
    }
  });

  test("setup preserves a router placement failure as the top-level error", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-placement-"));
    const error = new AppPlacementError({
      app: { kind: "global", id: "global", root: AbsolutePath.make(join(userDataRoot, "global")) },
      desiredProviderId: "docker",
      realizedProviderId: "lando",
      message: "Placement mismatch",
      remediation: "Run `lando poweroff`, then retry setup.",
    });
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
    });
    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: { ...makeTestRouterService(), setup: () => Effect.fail(error) },
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
          Effect.result,
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppPlacementError", remediation: error.remediation },
      });
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("rerunning setup after an interruption replaces partial readiness with a ready summary", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-resume-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const failingProxy = {
        ...makeTestRouterService(),
        setup: () =>
          Effect.fail(
            new ProxySetupError({
              message: "proxy interrupted",
              proxyId: "test-proxy",
              remediation: "Rerun `lando setup` once the proxy is reachable.",
            }),
          ),
      };

      const firstExit = await Effect.runPromiseExit(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: failingProxy,
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );
      expect(firstExit._tag).toBe("Failure");

      await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync: TestFileSyncEngine,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{ readonly id: string; readonly status: string }>;
      };

      expect(readiness.status).toBe("ready");
      expect(readiness.steps.map((step) => [step.id, step.status])).toEqual([
        ["provider", "satisfied"],
        ["ca", "satisfied"],
        ["proxy", "satisfied"],
        ["shell", "satisfied"],
        ["file-sync", "satisfied"],
      ]);
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "threads one run's host changes into provider and CA setup, and writes the shell profile as the user",
    async () => {
      const elevated: ReadonlyArray<string>[] = [];
      const privilege = makeTestPrivilegeService({
        elevate: (command: ReadonlyArray<string>) =>
          Effect.sync(() => {
            elevated.push([...command]);
            return { exitCode: 0, stdout: "", stderr: "" };
          }),
      });
      const providerSetupOptions: unknown[] = [];
      const caSetupOptions: unknown[] = [];
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: (options: unknown) =>
          Effect.sync(() => {
            providerSetupOptions.push(options);
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const ca = CertificateAuthority.of({
        ...makeTestCertificateAuthority(),
        setup: (options: unknown) =>
          Effect.sync(() => {
            caSetupOptions.push(options);
            return { trustStores: [] };
          }),
      });
      const home = await mkdtemp(join(tmpdir(), "lando-setup-profile-"));
      const profile = join(home, "new-dir", ".zshrc");
      try {
        await Effect.runPromise(
          setupSpec.run({ installDir: "/opt/lando" }).pipe(
            Effect.provide(
              Layer.mergeAll(
                buildSetupLayersWithPrivilege(registry, privilege, {
                  userDataRoot: AbsolutePath.make("/tmp/Lando User's Data"),
                }),
                Layer.succeed(CertificateAuthority, ca),
              ),
            ),
            Effect.provideService(CliInvocation, { ...processInvocationDefaults, env: profileEnv(profile) }),
          ),
        );

        // The provider and the CA apply planned host changes through the run's one applier; no
        // stage elevates on its own.
        const providerChanges = Reflect.get(Object(providerSetupOptions[0]), "hostChanges");
        expect(Reflect.get(Object(providerSetupOptions[0]), "privilege")).toBeUndefined();
        expect(Reflect.get(Object(caSetupOptions[0]), "privilege")).toBeUndefined();
        expect(typeof Reflect.get(Object(providerChanges), "apply")).toBe("function");
        expect(Reflect.get(Object(caSetupOptions[0]), "hostChanges")).toBe(providerChanges);
        // The profile is the user's file: written without elevation, owned by the user.
        expect(elevated).toEqual([]);
        const content = await readFile(profile, "utf-8");
        expect(content).toContain("LANDO4 shellenv");
        expect(content).toContain("/tmp/Lando User");
        expect((await stat(profile)).uid).toBe(process.getuid?.() ?? 0);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  /** Runs setup for `userDataRoot` as a user whose home and login shell are `home` and `shell`. */
  const runSetupAsShellUser = async (
    userDataRoot: string,
    home: string,
    shell: string,
    env: Readonly<Record<string, string>> = {},
  ): Promise<ReadonlyArray<MessageWarnEvent>> => {
    const provider = { ...TestRuntimeProvider, id: "lando", setup: () => Effect.void };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });
    const privilege = makeTestPrivilegeService({
      elevate: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const warnings: MessageWarnEvent[] = [];
    const events = EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          if (Schema.is(MessageWarnEvent)(event)) warnings.push(event);
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Effect.die("unused subscription queue"),
      waitFor: () => Effect.die("unused event wait"),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.die("unused event wait"),
      query: () => Effect.succeed([]),
    });
    await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(buildSetupLayersWithPrivilege(registry, privilege, { userDataRoot })),
        Effect.provideService(EventService, events),
        Effect.provideService(CliInvocation, {
          ...processInvocationDefaults,
          env: {
            ...process.env,
            LANDO_SHELL_PROFILE: "",
            XDG_CONFIG_HOME: "",
            HOME: home,
            SHELL: shell,
            ...env,
          },
        }),
      ),
    );
    return warnings.filter((warning) => warning.code === "LANDO_SHELL_PROFILE_NOT_WRITTEN");
  };

  test.skipIf(process.platform === "win32").each([
    ["/usr/bin/fish", ".config/fish/config.fish", "set -gx LANDO_USER_DATA_ROOT '"],
    ["/bin/tcsh", ".cshrc", "setenv LANDO_USER_DATA_ROOT '"],
    ["/bin/ksh", ".kshrc", "export LANDO_USER_DATA_ROOT='"],
  ] as const)(
    "a %s user gets the PATH block in the file that shell reads, in its syntax",
    async (shell, profile, assignment) => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-shell-profile-"));
      const userDataRoot = join(root, "data");
      const home = join(root, "home");
      try {
        await mkdir(userDataRoot);
        await mkdir(home);

        await runSetupAsShellUser(userDataRoot, home, shell);

        // Then that shell's own startup file holds the block, and uninstall can attribute it.
        const content = await readFile(join(home, profile), "utf-8");
        expect(content).toContain(`${assignment}${userDataRoot}'`);
        expect(inspectShellenvBlocks(content, (decoded) => decoded === userDataRoot)).toMatchObject({
          content: "\n",
          stripped: true,
        });
        expect(existsSync(join(home, ".profile"))).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "replaces a stale PATH block in place instead of adding a second one",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-stale-profile-"));
      const userDataRoot = join(root, "data");
      const home = join(root, "home");
      const profile = join(home, ".zshrc");
      try {
        // Given a profile whose block for this data root an older Lando wrote.
        await mkdir(userDataRoot);
        await mkdir(home);
        const stale = [
          "# >>> LANDO4 shellenv >>>",
          `export LANDO_USER_DATA_ROOT='${userDataRoot}'`,
          'export PATH="/retired/lando/bin:$PATH"',
          "# <<< LANDO4 shellenv <<<",
        ].join("\n");
        await writeFile(profile, `alias before=true\n${stale}\nalias after=true\n`);

        // When setup runs twice.
        await runSetupAsShellUser(userDataRoot, home, "/bin/zsh");
        const refreshed = await readFile(profile, "utf-8");
        await runSetupAsShellUser(userDataRoot, home, "/bin/zsh");

        // Then the one block is current where the stale one stood, and the user's lines survive.
        expect(refreshed).toStartWith("alias before=true\n# >>> LANDO4 shellenv >>>\n");
        expect(refreshed).toEndWith("# <<< LANDO4 shellenv <<<\nalias after=true\n");
        expect(refreshed).toContain(join(userDataRoot, "bin"));
        expect(refreshed).not.toContain("/retired/lando/bin");
        expect(refreshed.split("# >>> LANDO4 shellenv >>>")).toHaveLength(2);
        expect(await readFile(profile, "utf-8")).toBe(refreshed);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  /** An installer-managed copy under `root`: its executable and the install record proving it. */
  const seedInstallRecord = async (root: string, userDataRoot: string) => {
    const binary = join(root, "bin", "lando");
    const record = makeLandoPaths({ userDataRoot }).installRecordFile;
    await mkdir(dirname(binary), { recursive: true });
    await mkdir(dirname(record), { recursive: true });
    await writeFile(binary, "lando executable", { mode: 0o755 });
    const sha256 = createHash("sha256").update("lando executable").digest("hex");
    await writeFile(
      record,
      JSON.stringify({
        version: 1,
        data: {
          executable: { path: binary, sha256, size: 16, channel: "stable", platform: "linux-x64" },
          shellProfiles: [],
        },
      }),
    );
    return record;
  };

  test.skipIf(process.platform === "win32").each([
    [
      "only another data root's block",
      "export LANDO_USER_DATA_ROOT='/opt/other lando'",
      "another Lando data root",
      "foreign",
    ],
    [
      "a block with no readable data root",
      'export LANDO_USER_DATA_ROOT="$HOME/lando"',
      "no data root Lando can read",
      "unrecognized",
    ],
  ] as const)("setup records no profile that holds %s", async (_case, assignment, evidence, reason) => {
    const root = await mkdtemp(join(tmpdir(), "lando-setup-unrecorded-profile-"));
    const userDataRoot = join(root, "data");
    const home = join(root, "home");
    const profile = join(home, ".zshrc");
    try {
      const record = await seedInstallRecord(root, userDataRoot);
      await mkdir(home);
      const original = `alias l=ls\n# >>> LANDO4 shellenv >>>\n${assignment}\n# <<< LANDO4 shellenv <<<\n`;
      await writeFile(profile, original);

      const warnings = await runSetupAsShellUser(userDataRoot, home, "/bin/zsh");

      // Then the profile is unchanged, the record lists nothing, and readiness and a warning say why.
      expect(await readFile(profile, "utf-8")).toBe(original);
      expect(JSON.parse(await readFile(record, "utf-8")).data.shellProfiles).toEqual([]);
      const readiness = await Effect.runPromise(readSetupReadiness(userDataRoot));
      expect(readiness?.steps).toContainEqual(
        expect.objectContaining({
          id: "shell-profile",
          status: "unavailable",
          evidence: expect.stringContaining(evidence),
        }),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.body).toContain(evidence);
      expect(warnings[0]).toMatchObject({ context: { path: profile, reason } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32").each([
    ["~/.profile", ".profile", "/usr/bin/fish", "export LANDO_USER_DATA_ROOT='"],
    ["~/.config/fish/config.fish", ".config/fish/config.fish", "/bin/zsh", "set -gx LANDO_USER_DATA_ROOT '"],
    ["~/.tcshrc", ".tcshrc", "/bin/bash", "setenv LANDO_USER_DATA_ROOT '"],
    ["~/.login", ".login", "/usr/bin/fish", "setenv LANDO_USER_DATA_ROOT '"],
    ["~/lando.sh", "lando.sh", "/bin/tcsh", "export LANDO_USER_DATA_ROOT='"],
  ] as const)(
    "LANDO_SHELL_PROFILE=%s gets the syntax its file name implies, not $SHELL's",
    async (_name, profile, shell, assignment) => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-override-syntax-"));
      const userDataRoot = join(root, "data");
      const home = join(root, "home");
      try {
        await mkdir(userDataRoot);
        await mkdir(home);

        await runSetupAsShellUser(userDataRoot, home, shell, { LANDO_SHELL_PROFILE: join(home, profile) });

        expect(await readFile(join(home, profile), "utf-8")).toContain(`${assignment}${userDataRoot}'`);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "setup never rewrites its block into another syntax",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-other-syntax-"));
      const userDataRoot = join(root, "data");
      const home = join(root, "home");
      const profile = join(home, ".profile");
      try {
        // Given ~/.profile holding this data root's block in fish syntax.
        await mkdir(userDataRoot);
        await mkdir(home);
        const original = [
          "alias l=ls",
          "# >>> LANDO4 shellenv >>>",
          `set -gx LANDO_USER_DATA_ROOT '${userDataRoot}'`,
          "# <<< LANDO4 shellenv <<<",
          "",
        ].join("\n");
        await writeFile(profile, original);

        // When setup runs with that file as the override, which takes POSIX syntax.
        const warnings = await runSetupAsShellUser(userDataRoot, home, "/usr/bin/fish", {
          LANDO_SHELL_PROFILE: profile,
        });

        // Then the file is unchanged, and setup says why it added no block.
        expect(await readFile(profile, "utf-8")).toBe(original);
        expect(warnings).toEqual([
          expect.objectContaining({ context: { path: profile, reason: "other-syntax" } }),
        ]);
        const readiness = await Effect.runPromise(readSetupReadiness(userDataRoot));
        expect(readiness?.steps).toContainEqual(
          expect.objectContaining({ id: "shell-profile", status: "unavailable" }),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "uninstall finds every block setup wrote after the user's shell changes",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-recorded-profiles-"));
      const userDataRoot = join(root, "data");
      const home = join(root, "home");
      const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
      try {
        // Given an installer-managed copy: its executable and the install record that proves it.
        const record = await seedInstallRecord(root, userDataRoot);
        await mkdir(home);

        // When a tcsh user runs setup twice, adds a ~/.tcshrc, and runs setup again.
        await runSetupAsShellUser(userDataRoot, home, "/bin/tcsh");
        await runSetupAsShellUser(userDataRoot, home, "/bin/tcsh");
        await writeFile(join(home, ".tcshrc"), "alias ll ls -l\n");
        await runSetupAsShellUser(userDataRoot, home, "/bin/tcsh");

        // Then the record lists each file setup wrote once, with the block it holds.
        const cshrc = await readFile(join(home, ".cshrc"), "utf-8");
        const tcshrc = await readFile(join(home, ".tcshrc"), "utf-8");
        expect(cshrc).toStartWith("\n# >>> LANDO4 shellenv >>>\n");
        expect(tcshrc).toStartWith("alias ll ls -l\n\n# >>> LANDO4 shellenv >>>\n");
        expect(JSON.parse(await readFile(record, "utf-8")).data.shellProfiles).toEqual([
          { path: join(home, ".cshrc"), blockSha256: sha256(cshrc.slice(1, -1)) },
          { path: join(home, ".tcshrc"), blockSha256: sha256(tcshrc.slice("alias ll ls -l\n\n".length, -1)) },
        ]);

        // And a purge that now selects a fish profile still strips both, keeping the user's lines.
        const result = await Effect.runPromise(
          metaUninstallSpec
            .run({
              flags: { yes: true, purge: true },
              _userDataRoot: userDataRoot,
              _userCacheRoot: join(root, "cache"),
              _userConfRoot: join(root, "conf"),
              _shellProfilePath: join(home, ".config", "fish", "config.fish"),
              _listDiscoveredApps: async () => [],
            })
            .pipe(Effect.provide(PrivateFileAccessService.layer)),
        );
        expect(result.steps.find((step) => step.id === "shell-entries")).toMatchObject({
          outcome: "completed",
        });
        expect(await readFile(join(home, ".cshrc"), "utf-8")).toBe("\n");
        expect(await readFile(join(home, ".tcshrc"), "utf-8")).toBe("alias ll ls -l\n\n");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ["skip-shell-integration", { "skip-shell-integration": true }],
    ["unattended setup", { "no-interactive": true }],
  ] as const)("%s skips shell profile writes and elevates nothing", async (_name, flags) => {
    const home = await mkdtemp(join(tmpdir(), "lando-setup-profile-skip-"));
    const profile = join(home, ".profile");
    const elevated: ReadonlyArray<string>[] = [];
    const privilege = makeTestPrivilegeService({
      elevate: (command: ReadonlyArray<string>) =>
        Effect.sync(() => {
          elevated.push([...command]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
    });
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () => Effect.void,
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando", flags }).pipe(
        Effect.provide(
          buildSetupLayersWithPrivilege(registry, privilege, {
            userDataRoot: AbsolutePath.make("/tmp/lando-data"),
          }),
        ),
        Effect.provideService(CliInvocation, { ...processInvocationDefaults, env: profileEnv(profile) }),
      ),
    );

    expect(elevated).toEqual([]);
    expect(existsSync(profile)).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  test
    .skipIf(process.platform === "win32" || process.getuid?.() === 0)
    .each(["unwritable profile", "invalid install record"])(
    "fails setup when shell profile integration hits an %s",
    async (reason) => {
      const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-readiness-profile-fail-"));
      const locked = join(userDataRoot, "locked-profile");
      try {
        // Given either a profile the user cannot write or a corrupt install record.
        await writeFile(locked, "keep\n", { mode: 0o444 });
        const detail = reason === "unwritable profile" ? locked : "Install record is not valid JSON.";
        if (reason === "invalid install record") {
          await mkdir(join(userDataRoot, "install"));
          await writeFile(join(userDataRoot, "install", "record.json"), "{");
        }
        const provider = { ...TestRuntimeProvider, id: "lando", setup: () => Effect.void };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("lando")]),
          select: () => Effect.succeed(provider),
        });
        let elevations = 0;
        const privilege = makeTestPrivilegeService({
          elevate: () =>
            Effect.sync(() => {
              elevations += 1;
              return { exitCode: 0, stdout: "", stderr: "" };
            }),
        });

        // When setup attempts shell profile integration.
        const exit = await Effect.runPromiseExit(
          setupSpec
            .run({ installDir: "/opt/lando" })
            .pipe(
              Effect.provide(buildSetupLayersWithPrivilege(registry, privilege, { userDataRoot })),
              Effect.provideService(CliInvocation, { ...processInvocationDefaults, env: profileEnv(locked) }),
            ),
        );

        const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
          readonly steps: ReadonlyArray<{
            readonly id: string;
            readonly status: string;
            readonly evidence?: string;
            readonly remediation?: string;
          }>;
        };
        // Then it reports a typed failure naming the path, never elevates, and never writes the file.
        const shellSteps = readiness.steps.filter((step) => step.id === "shell-profile");
        expect(elevations).toBe(0);
        expect(await readFile(locked, "utf-8")).toBe("keep\n");
        expect(Exit.isFailure(exit)).toBe(true);
        if (!Exit.isFailure(exit)) throw new Error("expected shell profile integration failure");
        const failure = Cause.findErrorOption(exit.cause);
        const error = failure._tag === "Some" ? failure.value : undefined;
        expect(error).toBeInstanceOf(ShellProfileIntegrationError);
        if (reason === "unwritable profile") {
          expect(error instanceof ShellProfileIntegrationError ? error.path : undefined).toBe(locked);
        }
        expect(shellSteps).toHaveLength(1);
        expect(shellSteps[0]).toEqual(
          expect.objectContaining({ status: "failed", evidence: expect.stringContaining(detail) }),
        );
        // The SSH agent sidecar's own `shell` result survives the profile failure.
        const sidecar = readiness.steps.filter((step) => step.id === "shell");
        expect(sidecar).toHaveLength(1);
        expect(sidecar[0]?.evidence).not.toContain(detail);
      } finally {
        await rm(userDataRoot, { recursive: true, force: true });
      }
    },
  );

  test("validates network trust before provider and file-sync downloads and honors config proxy precedence", async () => {
    const calls: string[] = [];
    const observedProviderNetworks: unknown[] = [];
    const observedFileSyncNetworks: unknown[] = [];
    const previousHttpsProxy = process.env.HTTPS_PROXY;
    const previousHttpProxy = process.env.HTTP_PROXY;
    const previousNoProxy = process.env.NO_PROXY;
    process.env.HTTPS_PROXY = "http://env-proxy.example:8080";
    process.env.HTTP_PROXY = "http://env-http-proxy.example:8080";
    process.env.NO_PROXY = "env.example";
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow" as const,
          fileSyncTargets: "prepared-volume" as const,
        },
        setup: (options: { readonly network?: unknown }) =>
          Effect.sync(() => {
            observedProviderNetworks.push(options.network);
            calls.push("provider");
          }),
      };
      const fileSync = {
        ...TestFileSyncEngine,
        setup: (options: { readonly network?: unknown }) =>
          Effect.sync(() => {
            observedFileSyncNetworks.push(options.network);
            calls.push("file-sync");
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec
          .run({
            installDir: "/opt/lando",
            _networkProbe: (network: ResolvedSetupNetworkTrust) =>
              Effect.sync(() => {
                expect(network.proxy.https).toBe("http://config-proxy.example:8080");
                expect(network.proxy.noProxy).toEqual(["config.example"]);
                calls.push("network");
              }),
          })
          .pipe(
            Effect.provide(
              buildSetupLayersWithHostIntegrations(
                registry,
                {
                  ca: makeTestCertificateAuthority(),
                  proxy: makeTestRouterService(),
                  ssh: makeTestSshService(),
                  fileSync,
                },
                {
                  network: {
                    proxy: {
                      https: "http://config-proxy.example:8080",
                      noProxy: ["config.example"],
                    },
                    ca: { certs: [], trustHost: true },
                  },
                },
              ),
            ),
          ),
      );

      expect(calls).toEqual(["network", "provider", "file-sync"]);
      expect(observedProviderNetworks).toEqual(observedFileSyncNetworks);
      expect(observedProviderNetworks[0]).toMatchObject({
        proxy: { https: "http://config-proxy.example:8080", noProxy: ["config.example"] },
      });
    } finally {
      if (previousHttpsProxy === undefined) Reflect.deleteProperty(process.env, "HTTPS_PROXY");
      else process.env.HTTPS_PROXY = previousHttpsProxy;
      if (previousHttpProxy === undefined) Reflect.deleteProperty(process.env, "HTTP_PROXY");
      else process.env.HTTP_PROXY = previousHttpProxy;
      if (previousNoProxy === undefined) Reflect.deleteProperty(process.env, "NO_PROXY");
      else process.env.NO_PROXY = previousNoProxy;
    }
  });

  test("runs registered file-sync setup once without falling through to direct Mutagen provisioning", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-file-sync-engine-"));
    try {
      const calls: string[] = [];
      const observedNetworkTrustTags: string[] = [];
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow" as const,
          fileSyncTargets: "prepared-volume" as const,
        },
        setup: () =>
          Effect.sync(() => {
            calls.push("provider");
          }),
      };
      const fileSync = {
        ...TestFileSyncEngine,
        setup: () =>
          Effect.serviceOption(NetworkTrust).pipe(
            Effect.tap((trust) =>
              Effect.sync(() => {
                observedNetworkTrustTags.push(trust._tag);
                calls.push("file-sync");
              }),
            ),
            Effect.asVoid,
          ) as Effect.Effect<void, never, never>,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      expect(calls).toEqual(["provider", "file-sync"]);
      expect(observedNetworkTrustTags).toEqual(["Some"]);
      expect(setupSpec.render?.(result)).toContain("file-sync: installed");
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("reports provisioned Mutagen binaries without a live session client as unavailable", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-file-sync-no-client-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow" as const,
          fileSyncTargets: "prepared-volume" as const,
        },
        setup: () => Effect.void,
      };
      const fileSync = {
        ...TestFileSyncEngine,
        isAvailable: Effect.succeed(false),
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync,
              },
              { userDataRoot },
            ),
          ),
        ),
      );

      expect(applied(result).fileSyncStatus).toBe("unavailable");
      expect(setupSpec.render?.(result)).toContain(
        "file-sync: unavailable (ordinary mounts remain available)",
      );
      const readiness = JSON.parse(await readFile(setupReadinessPath(userDataRoot), "utf-8")) as {
        readonly status: string;
        readonly steps: ReadonlyArray<{
          readonly id: string;
          readonly status: string;
          readonly evidence: string;
          readonly remediation?: string;
        }>;
      };
      expect(readiness.status).toBe("ready");
      expect(readiness.steps.find((step) => step.id === "file-sync")).toMatchObject({
        status: "skipped",
        evidence: expect.stringMatching(
          /File-sync engine .+ is installed, but this build has no live file-sync session client\./,
        ),
        remediation: "Continue with ordinary mounts; accelerated file sync is unavailable in this build.",
      });
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("loads configured and environment CA certificate files before provider setup", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "lando-setup-network-ca-"));
    const configCert = join(tempRoot, "config.pem");
    const envCert = join(tempRoot, "env.pem");
    await Bun.write(configCert, testCaPem(0));
    await Bun.write(envCert, testCaPem(1));
    const previous = process.env.LANDO_NETWORK_CA_CERTS;
    process.env.LANDO_NETWORK_CA_CERTS = JSON.stringify([envCert]);
    const calls: string[] = [];
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () =>
          Effect.sync(() => {
            calls.push("provider");
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec
          .run({
            installDir: "/opt/lando",
            _networkProbe: (network: ResolvedSetupNetworkTrust) =>
              Effect.sync(() => {
                expect(network.ca.certs).toEqual([configCert, envCert]);
                expect(network.ca.loadedCerts.map((cert) => cert.path)).toEqual([configCert, envCert]);
                calls.push("network");
              }),
          })
          .pipe(
            Effect.provide(
              buildSetupLayers(registry, {
                network: { ca: { certs: [configCert], trustHost: true } },
              }),
            ),
          ),
      );

      expect(calls).toEqual(["network", "provider"]);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_NETWORK_CA_CERTS");
      else process.env.LANDO_NETWORK_CA_CERTS = previous;
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("reports service injection when setup resolves configured CAs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "lando-setup-inject-note-"));
    const corporateCert = join(tempRoot, "corporate-root.pem");
    await Bun.write(corporateCert, testCaPem(2));
    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayers(testRuntimeProviderRegistry, {
              network: { ca: { certs: [corporateCert], trustHost: true } },
            }),
          ),
        ),
      );

      expect(applied(result).networkCaInjectionConfigured).toBe(true);
      const rendered = renderedText(setupSpec.render?.(result)) ?? "";
      expect(rendered).toBe(`${setupCompleteOutput(TestRuntimeProvider.id)}\n${caInjectionNote}`);
      // Assert the rendered production note, not a test-local copy of the same string.
      expect(rendered.split("\n").at(-1)).not.toMatch(/\d/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("reports the same unquantified injection state for several resolved CAs", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "lando-setup-inject-note-many-"));
    const corporateCert = join(tempRoot, "corporate-root.pem");
    const partnerCert = join(tempRoot, "partner-root.pem");
    await Bun.write(corporateCert, testCaPem(2));
    await Bun.write(partnerCert, testCaPem(3));
    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayers(testRuntimeProviderRegistry, {
              network: { ca: { certs: [corporateCert, partnerCert], trustHost: true } },
            }),
          ),
        ),
      );

      expect(applied(result).networkCaInjectionConfigured).toBe(true);
      expect(setupSpec.render?.(result)).toBe(
        `${setupCompleteOutput(TestRuntimeProvider.id)}\n${caInjectionNote}`,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("does not report service injection when CA injection is disabled", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "lando-setup-inject-note-off-"));
    const corporateCert = join(tempRoot, "corporate-root.pem");
    await Bun.write(corporateCert, testCaPem(2));
    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayers(testRuntimeProviderRegistry, {
              network: { ca: { certs: [corporateCert], trustHost: true, injectIntoServices: false } },
            }),
          ),
        ),
      );

      expect(applied(result).networkCaInjectionConfigured).toBe(false);
      expect(setupSpec.render?.(result)).toBe(setupCompleteOutput(TestRuntimeProvider.id));
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("reports injection as unconfigured when no host CAs are configured", async () => {
    const result = await Effect.runPromise(
      setupSpec
        .run({ installDir: "/opt/lando" })
        .pipe(Effect.provide(buildSetupLayers(testRuntimeProviderRegistry))),
    );

    expect(applied(result).networkCaInjectionConfigured).toBe(false);
    expect(setupSpec.render?.(result)).toBe(setupCompleteOutput(TestRuntimeProvider.id));
  });

  test("uses proxy environment variables when network.proxy config is unset", async () => {
    const previousHttpsProxy = process.env.HTTPS_PROXY;
    const previousHttpProxy = process.env.HTTP_PROXY;
    const previousNoProxy = process.env.NO_PROXY;
    process.env.HTTPS_PROXY = "http://env-https-proxy.example:8080";
    process.env.HTTP_PROXY = "http://env-http-proxy.example:8080";
    process.env.NO_PROXY = "localhost,internal.example";
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      await Effect.runPromise(
        setupSpec
          .run({
            installDir: "/opt/lando",
            _networkProbe: (network: ResolvedSetupNetworkTrust) =>
              Effect.sync(() => {
                expect(network.proxy).toEqual({
                  http: "http://env-http-proxy.example:8080",
                  https: "http://env-https-proxy.example:8080",
                  noProxy: ["localhost", "internal.example"],
                  injectIntoServices: false,
                });
              }),
          })
          .pipe(Effect.provide(buildSetupLayers(registry))),
      );
    } finally {
      if (previousHttpsProxy === undefined) Reflect.deleteProperty(process.env, "HTTPS_PROXY");
      else process.env.HTTPS_PROXY = previousHttpsProxy;
      if (previousHttpProxy === undefined) Reflect.deleteProperty(process.env, "HTTP_PROXY");
      else process.env.HTTP_PROXY = previousHttpProxy;
      if (previousNoProxy === undefined) Reflect.deleteProperty(process.env, "NO_PROXY");
      else process.env.NO_PROXY = previousNoProxy;
    }
  });

  test("classifies unclassified probe failures by HTTP status, never by message text", () => {
    // Given: raw transport failures whose text merely mentions TLS or a proxy status.
    const request = HttpClientRequest.get("https://github.com/");
    const statusFailure = (status: number) =>
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.StatusCodeError({
          request,
          response: HttpClientResponse.fromWeb(request, new Response(null, { status })),
        }),
      });
    const transport = (cause: unknown) =>
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) });
    const cases = [
      [statusFailure(407), "proxy-authentication", "HTTP_PROXY"],
      [transport(new Error("HTTP 407 Proxy Authentication Required")), "blocked-endpoint", "network.proxy"],
      [
        transport(Object.assign(new TypeError("The TLS handshake failed"), { code: "EPROTO" })),
        "blocked-endpoint",
        "network.proxy",
      ],
      [new Error("self signed certificate in certificate chain"), "blocked-endpoint", "network.proxy"],
    ] as const;

    // When / Then
    for (const [failure, kind, remediationNeedle] of cases) {
      const error = classifySetupNetworkFailure(failure);
      expect(error.kind).toBe(kind);
      expect(error.remediation).toContain(remediationNeedle);
    }
  });

  test("maps HttpTrustError kinds from the HTTP client without re-classifying their text", () => {
    // Given: trust failures already classified by @lando/http-client, wrapped the way the probe sees them.
    const tunnel = (status: number) =>
      new HttpTrustError({
        message: `Proxy refused to open a tunnel: ${status}`,
        urlOrigin: "https://github.com",
        kind: "proxy-tunnel-refused",
        remediation: "Check proxy credentials and retry.",
        cause: Object.assign(new Error("tunnel"), { code: "ERR_PROXY_TUNNEL", status }),
      });
    const cases = [
      [tunnel(407), "proxy-authentication", "proxy credentials"],
      [tunnel(403), "proxy-tunnel-refused", "proxy credentials"],
      [
        new HttpTrustError({
          message: "TLS trust verification failed",
          urlOrigin: "https://github.com",
          kind: "missing-custom-ca",
          remediation: "Supply the issuer CA and retry.",
        }),
        "missing-custom-ca",
        "LANDO_NETWORK_CA_CERTS",
      ],
      [
        new HttpTrustError({
          message: "certificate has expired",
          urlOrigin: "https://github.com",
          kind: "certificate-invalid",
          remediation: "Check the server certificate and retry.",
        }),
        "certificate-invalid",
        "host clock",
      ],
      [
        new HttpTrustError({
          message: "blocked",
          urlOrigin: "https://github.com",
          kind: "blocked-endpoint",
          remediation: "Allow the registry endpoint and retry.",
        }),
        "blocked-endpoint",
        "network.proxy",
      ],
    ] as const;

    // When / Then: each kind maps to setup remediation and keeps the original cause; none recurses.
    for (const [trust, kind, remediationNeedle] of cases) {
      const error = classifySetupNetworkFailure(trust);
      expect(error.kind).toBe(kind);
      expect(error.remediation).toContain(remediationNeedle);
      expect(error.cause).toBe(trust);
    }
    expect(classifySetupNetworkFailure(cases[1][0]).message).toBe(cases[1][0].message);
    // An invalid certificate is not fixed by a CA, so its remediation never points at CA settings.
    const invalid = classifySetupNetworkFailure(cases[3][0]);
    expect(invalid.remediation).not.toContain("network.ca.certs");
    expect(invalid.remediation).not.toContain("LANDO_NETWORK_CA_CERTS");
  });

  test("default network trust probe uses resolved proxy and CA settings before setup downloads", async () => {
    const calls: string[] = [];
    const fetchInits: BunFetchRequestInit[] = [];
    const fetcher = async (_url: string | URL | Request, init?: BunFetchRequestInit): Promise<Response> => {
      calls.push("network");
      if (init !== undefined) fetchInits.push(init);
      return new Response(null, { status: 204 });
    };
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () =>
        Effect.sync(() => {
          calls.push("provider");
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(
          buildSetupLayers(
            registry,
            {
              network: {
                proxy: { https: "http://proxy.example:8080", noProxy: [] },
                ca: { certs: [], trustHost: true },
              },
            },
            fetcher as unknown as typeof fetch,
          ),
        ),
      ),
    );

    expect(calls).toEqual(["network", "provider"]);
    expect(fetchInits[0]).toMatchObject({
      method: "HEAD",
      proxy: { url: "http://proxy.example:8080", respectNoProxy: false },
    });
  });

  test("default network trust probe classifies blocked registry failures before setup downloads", async () => {
    let setupCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () =>
        Effect.sync(() => {
          setupCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    const exit = await Effect.runPromiseExit(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(
          buildSetupLayers(
            registry,
            {
              network: {
                proxy: { https: "http://proxy.example:8080", noProxy: [] },
                ca: { certs: [], trustHost: true },
              },
            },
            (() => {
              throw new Error("connect ETIMEDOUT github.com");
            }) as unknown as typeof fetch,
          ),
        ),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("expected setup network trust failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag !== "Some") throw new Error("expected typed setup network trust failure");
    const error = failure.value as {
      readonly _tag?: string;
      readonly kind?: string;
      readonly remediation?: string;
    };
    expect(error._tag).toBe("SetupNetworkTrustError");
    expect(error.kind).toBe("blocked-endpoint");
    expect(error.remediation ?? "").toContain("network.proxy");
    expect(setupCalls).toBe(0);
  });

  test("setup passes schema inject defaults to the network probe when network config is absent", async () => {
    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          _networkProbe: (network: ResolvedSetupNetworkTrust) =>
            Effect.sync(() => {
              expect(network.ca.injectIntoServices).toBe(true);
              expect(network.proxy.injectIntoServices).toBe(false);
            }),
        })
        .pipe(Effect.provide(buildSetupLayers(testRuntimeProviderRegistry))),
    );
  });

  test("setup passes configured inject flags to the network probe", async () => {
    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          _networkProbe: (network: ResolvedSetupNetworkTrust) =>
            Effect.sync(() => {
              expect(network.ca.injectIntoServices).toBe(false);
              expect(network.proxy.injectIntoServices).toBe(true);
            }),
        })
        .pipe(
          Effect.provide(
            buildSetupLayers(testRuntimeProviderRegistry, {
              network: {
                ca: { trustHost: true, certs: [], injectIntoServices: false },
                proxy: { noProxy: [], injectIntoServices: true },
              },
            }),
          ),
        ),
    );
  });

  test("network trust probe maps HTTP 407 responses to proxy authentication failures", async () => {
    const probeFetch = (() =>
      Promise.resolve(
        new Response(null, { status: 407, statusText: "Proxy Authentication Required" }),
      )) as unknown as typeof fetch;
    const exit = await Effect.runPromiseExit(
      defaultSetupNetworkTrustProbe({
        proxy: { https: "http://proxy.example:8080", noProxy: [], injectIntoServices: false },
        ca: { trustHost: true, certs: [], loadedCerts: [], injectIntoServices: true },
      }).pipe(Effect.provide(httpClientLayerWith({ fetch: probeFetch }))),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("expected proxy authentication failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag !== "Some") throw new Error("expected typed setup network trust failure");
    expect(failure.value.kind).toBe("proxy-authentication");
  });

  test("network trust probe runs for trustHost:false even with no proxy or custom CA", async () => {
    let probeCalls = 0;
    const probeFetch = ((_url: string, _init?: unknown) => {
      probeCalls += 1;
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as unknown as typeof fetch;

    await Effect.runPromise(
      defaultSetupNetworkTrustProbe({
        proxy: { noProxy: [], injectIntoServices: false },
        ca: { trustHost: false, certs: [], loadedCerts: [], injectIntoServices: true },
      }).pipe(Effect.provide(httpClientLayerWith({ fetch: probeFetch, systemCaPems: () => [] }))),
    );

    expect(probeCalls).toBe(1);
  });

  test("network trust probe stays skipped for trustHost:true with no proxy or custom CA", async () => {
    let probeCalls = 0;
    const probeFetch = ((_url: string, _init?: unknown) => {
      probeCalls += 1;
      return Promise.resolve(new Response(null, { status: 200 }));
    }) as unknown as typeof fetch;

    await Effect.runPromise(
      defaultSetupNetworkTrustProbe({
        proxy: { noProxy: [], injectIntoServices: false },
        ca: { trustHost: true, certs: [], loadedCerts: [], injectIntoServices: true },
      }).pipe(Effect.provide(httpClientLayerWith({ fetch: probeFetch, systemCaPems: () => [] }))),
    );

    expect(probeCalls).toBe(0);
  });

  test("preserves proxy authentication classification through the full setup path", async () => {
    let setupCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () =>
        Effect.sync(() => {
          setupCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    const exit = await Effect.runPromiseExit(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(
          buildSetupLayers(
            registry,
            {
              network: {
                proxy: { https: "http://proxy.example:8080", noProxy: [] },
                ca: { certs: [], trustHost: true },
              },
            },
            (() =>
              Promise.resolve(
                new Response(null, { status: 407, statusText: "Proxy Authentication Required" }),
              )) as unknown as typeof fetch,
          ),
        ),
      ),
    );

    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") throw new Error("expected proxy authentication failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag !== "Some") throw new Error("expected typed setup network trust failure");
    const error = failure.value as {
      readonly _tag?: string;
      readonly kind?: string;
      readonly remediation?: string;
    };
    expect(error._tag).toBe("SetupNetworkTrustError");
    expect(error.kind).toBe("proxy-authentication");
    expect(error.remediation ?? "").toContain("network.proxy");
    expect(setupCalls).toBe(0);
  });

  test("#2112 renders missing custom CA remediation once before long-download setup starts", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "lando-setup-network-ca-missing-"));
    const missingCert = join(tempRoot, "missing.pem");
    let setupCalls = 0;
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () =>
          Effect.sync(() => {
            setupCalls += 1;
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      const exit = await Effect.runPromiseExit(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(
          Effect.provide(
            buildSetupLayers(registry, {
              network: { ca: { certs: [missingCert], trustHost: true } },
            }),
          ),
        ),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag !== "Failure") throw new Error("expected failure");
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag !== "Some") throw new Error("expected a typed failure");
      const error = failure.value;
      if (!Schema.is(SetupNetworkTrustError)(error))
        throw new TypeError("expected setup network trust error");
      expect(error._tag).toBe("SetupNetworkTrustError");
      expect(error.kind).toBe("missing-custom-ca");
      expect(error.remediation).toContain("network.ca.certs");
      expect(error.remediation).toContain("LANDO_NETWORK_CA_CERTS");
      const report = buildBugReport({ error: failure.value, context: { commandId: "meta:setup" } });
      expect(report.remediation).toBe(error.remediation);
      expect(report.remediation).not.toContain("network.proxy");
      const rendered = renderPlainBugReport(report);
      expect(rendered.split(error.remediation).length - 1).toBe(1);
      expect(setupCalls).toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("reports file sync as already satisfied for native bind-mount providers", async () => {
    const calls: string[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: { ...TestRuntimeProvider.capabilities, bindMountPerformance: "native" as const },
      setup: () =>
        Effect.sync(() => {
          calls.push("provider");
        }),
    };
    const fileSync = {
      ...TestFileSyncEngine,
      setup: () => Effect.die("native bind-mount provider should not run file-sync setup"),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    const result = await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(
        Effect.provide(
          buildSetupLayersWithHostIntegrations(registry, {
            ca: makeTestCertificateAuthority(),
            proxy: makeTestRouterService(),
            ssh: makeTestSshService(),
            fileSync,
          }),
        ),
      ),
    );

    expect(calls).toEqual(["provider"]);
    expect(setupSpec.render?.(result)).toContain(fileSyncSatisfiedLine);
  });

  test("--skip-file-sync records deferred readiness without installing the configured engine", async () => {
    const userDataRoot = await mkdtemp(join(tmpdir(), "lando-setup-file-sync-deferred-"));
    try {
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        capabilities: {
          ...TestRuntimeProvider.capabilities,
          bindMountPerformance: "slow" as const,
          fileSyncTargets: "prepared-volume" as const,
        },
        setup: () => Effect.void,
      };
      const fileSync = {
        ...TestFileSyncEngine,
        id: "custom-sync",
        setup: () => Effect.die("--skip-file-sync should not run file-sync setup"),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });

      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando", flags: { "skip-file-sync": true } }).pipe(
          Effect.provide(
            buildSetupLayersWithHostIntegrations(
              registry,
              {
                ca: makeTestCertificateAuthority(),
                proxy: makeTestRouterService(),
                ssh: makeTestSshService(),
                fileSync,
              },
              { userDataRoot, defaultFileSyncEngine: "custom-sync" },
            ),
          ),
        ),
      );

      const readiness = await Effect.runPromise(readSetupReadiness(userDataRoot));
      expect(readiness?.status).toBe("deferred");
      expect(readiness?.steps.find((step) => step.id === "file-sync")?.status).toBe("deferred");
      expect(setupSpec.render?.(result)).toContain(
        "file-sync: engine installation skipped (run lando setup to install later)",
      );
    } finally {
      await rm(userDataRoot, { recursive: true, force: true });
    }
  });

  test("honors setup skip flags for provider, CA trust install, proxy, shell, and file sync", async () => {
    const calls: string[] = [];
    const caSetupOptions: CaSetupOptions[] = [];
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        bindMountPerformance: "slow" as const,
        fileSyncTargets: "prepared-volume" as const,
      },
      setup: () =>
        Effect.sync(() => {
          calls.push("provider");
        }),
    };
    const ca = {
      ...makeTestCertificateAuthority(),
      setup: (opts: CaSetupOptions) =>
        Effect.sync(() => {
          caSetupOptions.push(opts);
          calls.push("ca");
          return { trustStores: [] };
        }),
    };
    const proxy = {
      ...makeTestRouterService(),
      setup: () =>
        Effect.sync(() => {
          calls.push("proxy");
        }),
    };
    const ssh = {
      ...makeTestSshService(),
      setup: () =>
        Effect.sync(() => {
          calls.push("shell");
        }),
    };
    const fileSync = {
      ...TestFileSyncEngine,
      setup: () =>
        Effect.sync(() => {
          calls.push("file-sync");
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    await Effect.runPromise(
      setupSpec
        .run({
          installDir: "/opt/lando",
          flags: {
            "skip-provider": true,
            "skip-install-ca": true,
            "skip-proxy": true,
            "skip-shell-integration": true,
            "skip-file-sync": true,
          },
        })
        .pipe(Effect.provide(buildSetupLayersWithHostIntegrations(registry, { ca, proxy, ssh, fileSync }))),
    );

    expect(calls).toEqual(["ca"]);
    expect(caSetupOptions.map(({ force, skipTrustInstall }) => ({ force, skipTrustInstall }))).toEqual([
      { force: false, skipTrustInstall: true },
    ]);
  });

  test("invokes the selected runtime provider setup and renders the install dir", async () => {
    let setupCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      setup: () =>
        Effect.sync(() => {
          setupCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    const result = await Effect.runPromise(
      setupSpec.run({ installDir: "/opt/lando" }).pipe(Effect.provide(buildSetupLayers(registry))),
    );

    expect(setupCalls).toBe(1);
    expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("lando"));
  });

  describe("system-runtime providers require an existing installation", () => {
    for (const id of ["docker", "podman"] as const) {
      test(`--provider=${id} fails with remediation when the system runtime is unavailable`, async () => {
        let setupCalls = 0;
        const provider = {
          ...TestRuntimeProvider,
          id,
          isAvailable: Effect.succeed(false),
          setup: () =>
            Effect.sync(() => {
              setupCalls += 1;
            }),
        };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("lando"), ProviderId.make(id)]),
          select: () => Effect.succeed(provider),
        });

        const exit = await Effect.runPromiseExit(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: id } })
            .pipe(Effect.provide(buildSetupLayers(registry))),
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag !== "Failure") throw new Error("expected failure");
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag !== "Some") throw new Error("expected a typed failure");
        const error = failure.value as {
          readonly _tag?: string;
          readonly providerId?: string;
          readonly remediation?: string;
        };
        expect(error._tag).toBe("ProviderUnavailableError");
        expect(error.providerId).toBe(id);
        expect(error.remediation ?? "").toContain(`lando setup --provider=${id}`);
        expect(error.remediation ?? "").toContain("lando setup --provider=lando");
        expect(error.remediation ?? "").not.toContain("`lando setup` (the default)");
        expect(error.remediation ?? "").not.toMatch(/lando setup(?! --provider)/u);
        expect(setupCalls).toBe(0);
      });

      test(`--provider=${id} --skip-provider skips availability probing and provider setup`, async () => {
        let setupCalls = 0;
        const provider = {
          ...TestRuntimeProvider,
          id,
          isAvailable: Effect.die("availability probe should be skipped"),
          setup: () =>
            Effect.sync(() => {
              setupCalls += 1;
            }),
        };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("lando"), ProviderId.make(id)]),
          select: () => Effect.succeed(provider),
        });

        const result = await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: id, "skip-provider": true } })
            .pipe(Effect.provide(buildSetupLayers(registry))),
        );

        expect(setupCalls).toBe(0);
        expect(setupSpec.render?.(result)).toBe(setupCompleteOutput(id));
      });

      test(`--provider=${id} proceeds when the system runtime is available`, async () => {
        let setupCalls = 0;
        const provider = {
          ...TestRuntimeProvider,
          id,
          isAvailable: Effect.succeed(true),
          setup: () =>
            Effect.sync(() => {
              setupCalls += 1;
            }),
        };
        const registry = makeTestRuntimeProviderRegistry({
          list: Effect.succeed([ProviderId.make("lando"), ProviderId.make(id)]),
          select: () => Effect.succeed(provider),
        });

        const result = await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: id } })
            .pipe(Effect.provide(buildSetupLayers(registry))),
        );

        expect(setupCalls).toBe(1);
        expect(setupSpec.render?.(result)).toBe(setupCompleteOutput(id));
      });
    }
  });

  test("honors an explicit provider flag when selecting setup provider", async () => {
    let selectedProvider: string | undefined;
    let setupCalls = 0;
    const provider = {
      ...TestRuntimeProvider,
      id: "podman",
      setup: () =>
        Effect.sync(() => {
          setupCalls += 1;
        }),
    };
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando"), ProviderId.make("podman")]),
      select: (plan?: AppPlanBase | ProviderId) => {
        selectedProvider = typeof plan === "string" ? plan : plan?.provider;
        return Effect.succeed(provider);
      },
    });

    const result = await Effect.runPromise(
      setupSpec
        .run({ installDir: "/opt/lando", flags: { provider: "podman" } })
        .pipe(Effect.provide(buildSetupLayers(registry))),
    );

    expect(selectedProvider).toBe("podman");
    expect(setupCalls).toBe(1);
    expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("podman"));
  });

  test("invokes provider-lando setup with fake bundle and Podman API clients", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-setup-command-"));
    const bundleBytes = new TextEncoder().encode("fake lando runtime bundle");
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        providerSocketPath: join(stateDir, "podman.sock"),
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.void,
        },
        podmanCommand: { version: Effect.succeed("podman version 6.0.2") },
        runtimeBundleDownloader: {
          download: Effect.succeed({
            version: "0.0.0-test",
            bytes: bundleBytes,
            sha256: sha256(bundleBytes),
          }),
        },
        stateDir,
      }),
    );
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(Effect.provide(buildSetupLayers(registry))),
      );

      expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("lando"));
      expect(JSON.parse(await readFile(providerStatePath(stateDir), "utf8"))).toEqual({
        podmanVersion: "6.0.2",
        runtimeBundleVersion: "0.0.0-test",
        runtimeBundleSha256: sha256(bundleBytes),
        socketPath: join(stateDir, "podman.sock"),
      });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("invokes provider-lando setup with runtime bundle extraction and persisted bin path", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-setup-command-state-"));
    const runtimeRoot = await mkdtemp(join(tmpdir(), "lando-provider-setup-command-runtime-"));
    const runtimeBinDir = join(runtimeRoot, "runtime", "bin");
    const helper = nativeInitHelperFixture();
    const encoder = new TextEncoder();
    const bundleBytes = buildRuntimeTarGz([
      { path: "podman", bytes: encoder.encode("podman") },
      { path: "gvproxy", bytes: encoder.encode("gvproxy") },
      { path: "catatonit", bytes: helper.elf },
      { path: "licenses/catatonit/COPYING", bytes: helper.licenseBytes },
    ]);
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        sanitizeAppliedPlan: stripHostProxyRunLando,
        platform: "linux",
        arch: "x64",
        providerSocketPath: join(runtimeRoot, "run", "podman.sock"),
        providerPidPath: join(runtimeRoot, "run", "podman.pid"),
        runtimeStorageDir: join(runtimeRoot, "storage"),
        runtimeRunDir: join(runtimeRoot, "run"),
        runtimeConfigDir: join(runtimeRoot, "config"),
        artifactDownload: helper.download,
        _catatonitPackage: helper.pkg,
        podmanService: {
          launch: () => Effect.succeed(4567),
          isAlive: () => Effect.succeed(true),
          isServiceProcess: () => Effect.succeed(true),
          terminate: () => Effect.void,
        },
        rootlessProbes: {
          probe: () => ({
            subidConfigured: true,
            subidRangeSufficient: true,
            subidRangesDisjoint: true,
            hasUidmapTools: true,
            cgroupsV2Delegated: true,
            xdgRuntimeDir: {
              privateRuntimeDir: "/run/user/1000/lando-test",
              base: "/run/user/1000",
              rejected: [],
            },
          }),
        },
        podmanApi: {
          info: Effect.succeed({ version: { Version: "6.0.2" } }),
          ping: Effect.void,
        },
        podmanCommand: { version: Effect.succeed("podman version 6.0.2") },
        runtimeBundleDownloader: {
          download: Effect.succeed({
            version: helper.version,
            bytes: bundleBytes,
            sha256: sha256(bundleBytes),
          }),
        },
        stateDir,
        runtimeBinDir,
      }),
    );
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([ProviderId.make("lando")]),
      select: () => Effect.succeed(provider),
    });

    try {
      const result = await Effect.runPromise(
        setupSpec.run({ installDir: "/opt/lando" }).pipe(Effect.provide(buildSetupLayers(registry))),
      );

      expect(setupSpec.render?.(result)).toBe(setupCompleteOutput("lando"));
      expect((await stat(join(runtimeBinDir, "podman"))).mode & 0o111).not.toBe(0);
      expect((await stat(join(runtimeBinDir, "gvproxy"))).mode & 0o111).not.toBe(0);
      expect(new Uint8Array(await readFile(join(runtimeBinDir, "catatonit")))).toEqual(
        new Uint8Array(helper.elf),
      );
      expect(new Uint8Array(await readFile(join(runtimeBinDir, "licenses/catatonit/COPYING")))).toEqual(
        helper.licenseBytes,
      );
      expect(JSON.parse(await readFile(providerStatePath(stateDir), "utf8"))).toEqual({
        podmanVersion: "6.0.2",
        runtimeBundleVersion: helper.version,
        runtimeBundleSha256: sha256(bundleBytes),
        runtimeBinDir,
        socketPath: join(runtimeRoot, "run", "podman.sock"),
      });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
      await rm(runtimeRoot, { recursive: true, force: true });
    }
  });

  describe("provider selection precedence", () => {
    test("flag selection scopes CA, router, shell and file-sync to Docker despite stale configuration", async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-override-"));
      const previous = process.env.LANDO_USER_CONF_ROOT;
      process.env.LANDO_USER_CONF_ROOT = root;
      try {
        const observed: string[] = [];
        const observe = hostProviderId.pipe(
          Effect.tap((id) =>
            Effect.sync(() => {
              observed.push(id);
            }),
          ),
          Effect.asVoid,
          Effect.orDie,
        );
        const provider = {
          ...TestRuntimeProvider,
          id: "docker",
          isAvailable: Effect.succeed(true),
          capabilities: {
            ...TestRuntimeProvider.capabilities,
            bindMountPerformance: "slow" as const,
            fileSyncTargets: "prepared-volume" as const,
          },
        };
        const { registry } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec.run({ flags: { provider: "docker" } }).pipe(
            Effect.provide(
              buildSetupLayersWithHostIntegrations(
                registry,
                {
                  ca: {
                    ...makeTestCertificateAuthority(),
                    setup: () => Effect.as(observe, { trustStores: [] }),
                  },
                  proxy: { ...makeTestRouterService(), setup: () => observe },
                  ssh: { ...makeTestSshService(), setup: () => observe },
                  fileSync: { ...TestFileSyncEngine, setup: () => observe },
                },
                { defaultProviderId: ProviderId.make("lando") },
              ),
            ),
          ),
        );
        expect(observed).toEqual(["docker", "docker", "docker", "docker"]);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previous;
        await rm(root, { recursive: true, force: true });
      }
    });

    test("provider persistence failure is returned instead of reporting successful setup", async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-write-error-"));
      const previous = process.env.LANDO_USER_CONF_ROOT;
      process.env.LANDO_USER_CONF_ROOT = root;
      try {
        await mkdir(join(root, "config.yml"));
        const { registry } = buildRegistryThatCapturesPlan({
          ...TestRuntimeProvider,
          id: "docker",
          isAvailable: Effect.succeed(true),
        });
        const result = await Effect.runPromise(
          setupSpec
            .run({ flags: { provider: "docker" } })
            .pipe(Effect.provide(buildSetupLayers(registry)), Effect.result),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ConfigError" } });
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previous;
        await rm(root, { recursive: true, force: true });
      }
    });
    const recordingPrompter = (chosen: string): { prompter: InteractionServiceShape; calls: number } => {
      const state = { calls: 0 };
      const prompter: InteractionServiceShape = InteractionService.of({
        id: "test",
        isInteractive: Effect.succeed(true),
        prompt: () => Effect.die("unused"),
        promptAll: () => Effect.die("unused"),
        confirm: () => Effect.succeed(false),
        select: () =>
          Effect.sync(() => {
            state.calls += 1;
            return chosen as never;
          }),
        secret: () => Effect.die("unused"),
      });
      return {
        prompter,
        get calls() {
          return state.calls;
        },
      };
    };

    test("default-source selection resolves through InteractionService.select", async () => {
      const recorder = recordingPrompter("podman");
      const chosen = await Effect.runPromise(
        maybeSelectSetupProvider({
          resolution: {
            providerId: ProviderId.make("lando"),
            source: "default",
            inputs: { capabilityDefault: ProviderId.make("lando") },
          },
          yes: false,
          nonInteractive: false,
          skipProvider: false,
          interaction: recorder.prompter,
        }),
      );
      expect(String(chosen.providerId)).toBe("podman");
      expect(chosen.source).toBe("prompt");
      expect(recorder.calls).toBe(1);
    });

    test("interactive provider choice is persisted after provider setup succeeds", async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-setup-prompt-persist-"));
      const previous = process.env.LANDO_USER_CONF_ROOT;
      const previousProvider = process.env.LANDO_PROVIDER;
      process.env.LANDO_USER_CONF_ROOT = root;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const recorder = recordingPrompter("podman");
        const { registry } = buildRegistryThatCapturesPlan({
          ...TestRuntimeProvider,
          id: "podman",
          isAvailable: Effect.succeed(true),
        });
        await Effect.runPromise(
          setupSpec
            .run({})
            .pipe(
              Effect.provideService(InteractionService, recorder.prompter),
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: null })),
            ),
        );
        expect(recorder.calls).toBe(1);
        expect(await readFile(join(root, "config.yml"), "utf8")).toContain("defaultProviderId: podman");
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previous;
        if (previousProvider === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
        else process.env.LANDO_PROVIDER = previousProvider;
        await rm(root, { recursive: true, force: true });
      }
    });

    test("fresh setup through production config loading offers the provider prompt", async () => {
      // Given: no config.yml, so no authored defaultProviderId.
      const root = await mkdtemp(join(tmpdir(), "lando-setup-fresh-prompt-"));
      const keys = [
        "LANDO_USER_CONF_ROOT",
        "LANDO_USER_DATA_ROOT",
        "LANDO_USER_CACHE_ROOT",
        "LANDO_PROVIDER",
      ];
      const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      process.env.LANDO_USER_CONF_ROOT = join(root, "conf");
      process.env.LANDO_USER_DATA_ROOT = join(root, "data");
      process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const recorder = recordingPrompter("podman");
        const { registry } = buildRegistryThatCapturesPlan({
          ...TestRuntimeProvider,
          id: "podman",
          isAvailable: Effect.succeed(true),
        });
        // When
        await Effect.runPromise(
          setupSpec
            .run({})
            .pipe(
              Effect.provideService(InteractionService, recorder.prompter),
              Effect.provide(LandoConfigService.layer),
              Effect.provide(buildSetupLayers(registry)),
            ),
        );
        // Then
        expect(recorder.calls).toBe(1);
      } finally {
        for (const key of keys) {
          const value = previous[key];
          if (value === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = value;
        }
        await rm(root, { recursive: true, force: true });
      }
    });

    test("provider selection propagates interactive cancellation", async () => {
      const cancellation = new InteractionCancelledError({
        message: "Provider selection cancelled.",
        promptName: "provider",
        remediation: "Run lando setup --provider=docker to select a provider without this prompt.",
      });
      const interaction = {
        ...recordingPrompter("lando").prompter,
        select: () => Effect.fail(cancellation),
      };

      const exit = await Effect.runPromiseExit(
        maybeSelectSetupProvider({
          resolution: {
            providerId: ProviderId.make("lando"),
            source: "default",
            inputs: { capabilityDefault: ProviderId.make("lando") },
          },
          yes: false,
          nonInteractive: false,
          skipProvider: false,
          interaction,
        }),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") expect(failure.value).toBe(cancellation);
      }
    });

    test("provider selection falls back when interaction is unavailable", async () => {
      const interaction = {
        ...recordingPrompter("podman").prompter,
        select: () =>
          Effect.fail(
            new InteractionUnavailableError({
              message: "No interactive renderer is available.",
              serviceId: "unavailable",
              capability: "select",
              remediation: "Run non-interactively.",
            }),
          ),
      };

      const chosen = await Effect.runPromise(
        maybeSelectSetupProvider({
          resolution: {
            providerId: ProviderId.make("lando"),
            source: "default",
            inputs: { capabilityDefault: ProviderId.make("lando") },
          },
          yes: false,
          nonInteractive: false,
          skipProvider: false,
          interaction,
        }),
      );

      expect(String(chosen.providerId)).toBe("lando");
    });

    test("non-default source skips the provider prompt entirely", async () => {
      const recorder = recordingPrompter("podman");
      const chosen = await Effect.runPromise(
        maybeSelectSetupProvider({
          resolution: {
            providerId: ProviderId.make("docker"),
            source: "flag",
            inputs: { flag: ProviderId.make("docker"), capabilityDefault: ProviderId.make("lando") },
          },
          yes: false,
          nonInteractive: false,
          skipProvider: false,
          interaction: recorder.prompter,
        }),
      );
      expect(String(chosen.providerId)).toBe("docker");
      expect(recorder.calls).toBe(0);
    });

    test("--yes / --no-interactive / --skip-provider keep the resolved default without prompting", async () => {
      for (const gate of [
        { yes: true, nonInteractive: false, skipProvider: false },
        { yes: false, nonInteractive: true, skipProvider: false },
        { yes: false, nonInteractive: false, skipProvider: true },
      ]) {
        const recorder = recordingPrompter("podman");
        const chosen = await Effect.runPromise(
          maybeSelectSetupProvider({
            resolution: {
              providerId: ProviderId.make("lando"),
              source: "default",
              inputs: { capabilityDefault: ProviderId.make("lando") },
            },
            ...gate,
            interaction: recorder.prompter,
          }),
        );
        expect(String(chosen.providerId)).toBe("lando");
        expect(recorder.calls).toBe(0);
      }
    });

    const buildRegistryThatCapturesPlan = (provider: typeof TestRuntimeProvider) => {
      const observed: { providerId?: string | undefined } = {};
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([
          ProviderId.make("lando"),
          ProviderId.make("docker"),
          ProviderId.make("podman"),
        ]),
        select: (plan?: AppPlanBase | ProviderId) => {
          observed.providerId = typeof plan === "string" ? plan : plan?.provider;
          return Effect.succeed(provider);
        },
      });
      return { registry, observed };
    };

    test("LANDO_PROVIDER overrides config and the capability default without being persisted", async () => {
      const previous = process.env.LANDO_PROVIDER;
      const previousConfRoot = process.env.LANDO_USER_CONF_ROOT;
      const confRoot = await mkdtemp(join(tmpdir(), "lando-setup-env-provider-"));
      process.env.LANDO_PROVIDER = "podman";
      process.env.LANDO_USER_CONF_ROOT = confRoot;
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "podman",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando" })
            .pipe(
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: ProviderId.make("docker") })),
            ),
        );
        expect(observed.providerId).toBe("podman");
        expect(await Bun.file(join(confRoot, "config.yml")).exists()).toBe(false);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
        else process.env.LANDO_PROVIDER = previous;
        if (previousConfRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previousConfRoot;
        await rm(confRoot, { recursive: true, force: true });
      }
    });

    test("--provider flag overrides LANDO_PROVIDER", async () => {
      const previous = process.env.LANDO_PROVIDER;
      process.env.LANDO_PROVIDER = "podman";
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "docker",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: "docker" } })
            .pipe(Effect.provide(buildSetupLayers(registry))),
        );
        expect(observed.providerId).toBe("docker");
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
        else process.env.LANDO_PROVIDER = previous;
      }
    });

    test("honors configured defaultProviderId when neither flag nor env is set", async () => {
      const previous = process.env.LANDO_PROVIDER;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { "no-interactive": true } })
            .pipe(
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: ProviderId.make("docker") })),
            ),
        );
        expect(observed.providerId).toBe("docker");
      } finally {
        if (previous !== undefined) process.env.LANDO_PROVIDER = previous;
      }
    });

    test("--yes with defaultProviderId: docker selects docker without prompting", async () => {
      const previous = process.env.LANDO_PROVIDER;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const recorder = recordingPrompter("docker");
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { yes: true } })
            .pipe(
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(GlobalConfigSources, { env: {}, sources: { user: false, env: false } }),
                  Layer.succeed(PathsService, makeLandoPaths()),
                  BunFileSystem.layer,
                  Layer.succeed(RuntimeProviderRegistry, registry),
                  Layer.succeed(
                    ConfigService,
                    ConfigService.of(makeConfigService({ defaultProviderId: ProviderId.make("docker") })),
                  ),
                  Layer.succeed(Downloader, Downloader.of(testDownloader.service)),
                  Layer.succeed(InteractionService, InteractionService.of(recorder.prompter)),
                  httpClientLayerWith({ fetch: okProbeFetch }),
                ),
              ),
            ),
        );
        expect(observed.providerId).toBe("docker");
        expect(recorder.calls).toBe(0);
      } finally {
        if (previous !== undefined) process.env.LANDO_PROVIDER = previous;
      }
    });

    test("explicit --provider=lando selects lando even when leftover defaultProviderId is docker", async () => {
      const previous = process.env.LANDO_PROVIDER;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: "lando" } })
            .pipe(
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: ProviderId.make("docker") })),
            ),
        );
        expect(observed.providerId).toBe("lando");
      } finally {
        if (previous !== undefined) process.env.LANDO_PROVIDER = previous;
      }
    });

    test("falls back to capability default `lando` when config has no defaultProviderId and no env/flag", async () => {
      const previous = process.env.LANDO_PROVIDER;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando" })
            .pipe(Effect.provide(buildSetupLayers(registry, { defaultProviderId: null }))),
        );
        expect(observed.providerId).toBe("lando");
      } finally {
        if (previous !== undefined) process.env.LANDO_PROVIDER = previous;
      }
    });

    test("systemRuntimeUnavailableError remediation does not recommend plain lando setup", () => {
      for (const id of ["docker", "podman"] as const) {
        const error = systemRuntimeUnavailableError(id);
        expect(error._tag).toBe("ProviderUnavailableError");
        expect(error.providerId).toBe(id);
        expect(error.remediation).toContain(`lando setup --provider=${id}`);
        expect(error.remediation).toContain("lando setup --provider=lando");
        expect(error.remediation).not.toContain("`lando setup` (the default)");
        expect(error.remediation).not.toMatch(/lando setup(?! --provider)/u);
      }
    });

    test("setup --provider=docker surfaces Docker API version ranges", async () => {
      const provider = {
        ...TestRuntimeProvider,
        id: "docker",
        isAvailable: Effect.fail(
          new ProviderUnavailableError({
            providerId: "docker",
            operation: "docker-api",
            message:
              "Cannot negotiate a Docker Engine API version. Lando supports 1.43-1.44; this daemon reports 1.50-1.55.",
            details: { kind: "docker-api-version", ourRange: "1.43-1.44", daemonRange: "1.50-1.55" },
            remediation: "Install or start the `docker` provider and confirm it can perform `docker-api`.",
          }),
        ),
      };
      const { registry } = buildRegistryThatCapturesPlan(provider);
      const failure = await Effect.runPromise(
        setupSpec
          .run({ installDir: "/opt/lando", flags: { provider: "docker" } })
          .pipe(Effect.provide(buildSetupLayers(registry)), Effect.flip),
      );
      if (!(failure instanceof ProviderUnavailableError)) throw failure;
      expect(failure.message).toContain("1.43-1.44");
      expect(failure.message).toContain("1.50-1.55");
    });

    for (const id of ["docker", "podman"] as const) {
      test(`persists --provider=${id} as defaultProviderId`, async () => {
        const confRoot = await mkdtemp(join(tmpdir(), `lando-setup-persist-${id}-`));
        const previousConf = process.env.LANDO_USER_CONF_ROOT;
        process.env.LANDO_USER_CONF_ROOT = confRoot;
        try {
          const provider = {
            ...TestRuntimeProvider,
            id,
            isAvailable: Effect.succeed(true),
            setup: () => Effect.void,
          };
          const { registry } = buildRegistryThatCapturesPlan(provider);
          await Effect.runPromise(
            setupSpec
              .run({ installDir: "/opt/lando", flags: { provider: id } })
              .pipe(Effect.provide(buildSetupLayers(registry))),
          );
          expect(await readFile(join(confRoot, "config.yml"), "utf8")).toContain(`defaultProviderId: ${id}`);
        } finally {
          if (previousConf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
          else process.env.LANDO_USER_CONF_ROOT = previousConf;
          await rm(confRoot, { recursive: true, force: true });
        }
      });
    }

    test("setup --yes after a persisted --provider=docker selects docker", async () => {
      const previous = process.env.LANDO_PROVIDER;
      const confRoot = await mkdtemp(join(tmpdir(), "lando-setup-persist-then-yes-"));
      const previousConf = process.env.LANDO_USER_CONF_ROOT;
      process.env.LANDO_USER_CONF_ROOT = confRoot;
      Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
      try {
        const dockerProvider = {
          ...TestRuntimeProvider,
          id: "docker",
          isAvailable: Effect.succeed(true),
          setup: () => Effect.void,
        };
        const { registry: dockerRegistry } = buildRegistryThatCapturesPlan(dockerProvider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: "docker" } })
            .pipe(Effect.provide(buildSetupLayers(dockerRegistry))),
        );
        expect(await readFile(join(confRoot, "config.yml"), "utf8")).toContain("defaultProviderId: docker");

        const landoProvider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(landoProvider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { yes: true } })
            .pipe(
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: ProviderId.make("docker") })),
            ),
        );
        expect(observed.providerId).toBe("docker");
        expect(await readFile(join(confRoot, "config.yml"), "utf8")).toContain("defaultProviderId: docker");
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
        else process.env.LANDO_PROVIDER = previous;
        if (previousConf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previousConf;
        await rm(confRoot, { recursive: true, force: true });
      }
    });

    test("LANDO_PROVIDER=docker selects docker without writing defaultProviderId", async () => {
      const previous = process.env.LANDO_PROVIDER;
      const confRoot = await mkdtemp(join(tmpdir(), "lando-setup-env-no-write-"));
      const previousConf = process.env.LANDO_USER_CONF_ROOT;
      process.env.LANDO_USER_CONF_ROOT = confRoot;
      process.env.LANDO_PROVIDER = "docker";
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "docker",
          isAvailable: Effect.succeed(true),
          setup: () => Effect.void,
        };
        const { registry, observed } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec.run({ installDir: "/opt/lando" }).pipe(Effect.provide(buildSetupLayers(registry))),
        );
        expect(observed.providerId).toBe("docker");
        await expect(readFile(join(confRoot, "config.yml"), "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
      } finally {
        if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_PROVIDER");
        else process.env.LANDO_PROVIDER = previous;
        if (previousConf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previousConf;
        await rm(confRoot, { recursive: true, force: true });
      }
    });

    test("persists --provider=lando as defaultProviderId", async () => {
      const confRoot = await mkdtemp(join(tmpdir(), "lando-setup-persist-lando-"));
      const previousConf = process.env.LANDO_USER_CONF_ROOT;
      process.env.LANDO_USER_CONF_ROOT = confRoot;
      try {
        const provider = {
          ...TestRuntimeProvider,
          id: "lando",
          setup: () => Effect.void,
        };
        const { registry } = buildRegistryThatCapturesPlan(provider);
        await Effect.runPromise(
          setupSpec
            .run({ installDir: "/opt/lando", flags: { provider: "lando" } })
            .pipe(
              Effect.provide(buildSetupLayers(registry, { defaultProviderId: ProviderId.make("docker") })),
            ),
        );
        expect(await readFile(join(confRoot, "config.yml"), "utf8")).toContain("defaultProviderId: lando");
      } finally {
        if (previousConf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
        else process.env.LANDO_USER_CONF_ROOT = previousConf;
        await rm(confRoot, { recursive: true, force: true });
      }
    });
  });
});

describe.skipIf(process.platform !== "linux")("podman socket fallback pinning", () => {
  test("setup does not reach DOCKER_HOST or the default socket when a test socket is pinned", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-setup-socket-pin-"));
    const dockerHostSocket = join(root, "docker-host.sock");
    const xdgRuntimeDir = join(root, "runtime");
    const defaultSocket = join(xdgRuntimeDir, "podman", "podman.sock");
    await mkdir(dirname(defaultSocket), { recursive: true });
    const accepted: string[] = [];
    const listen = (path: string, label: string): Promise<Server> =>
      new Promise((resolve, reject) => {
        const server = createServer((socket) => {
          accepted.push(label);
          socket.destroy();
        });
        server.once("error", reject);
        server.listen(path, () => resolve(server));
      });
    const servers: Server[] = [];
    try {
      servers.push(await listen(dockerHostSocket, "DOCKER_HOST"));
      servers.push(await listen(defaultSocket, "XDG_RUNTIME_DIR default"));
      const result = await runCommand([process.execPath, sourceCliPath, "setup"], coreRoot, {
        PATH: "/no-such-path",
        LANDO_PROVIDER: "podman",
        LANDO_TEST_PODMAN_SOCKET: join(root, "no-podman.sock"),
        LANDO_USER_CACHE_ROOT: join(root, "cache"),
        LANDO_USER_CONF_ROOT: join(root, "conf"),
        LANDO_USER_DATA_ROOT: join(root, "data"),
        LANDO_SYSTEM_PLUGIN_ROOT: join(root, "system-plugins"),
        DOCKER_HOST: `unix://${dockerHostSocket}`,
        XDG_RUNTIME_DIR: xdgRuntimeDir,
      });
      expect(result.exitCode).not.toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(accepted).toEqual([]);
    } finally {
      await Promise.all(
        servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
      );
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(process.platform !== "linux" || process.arch !== "x64")("compiled setup install dir", () => {
  let helperDir = "";
  let root = "";
  beforeAll(async () => {
    helperDir = await stubContainerHelperDir();
    root = await mkdtemp(join(tmpdir(), "lando-compiled-setup-"));
  });
  afterAll(async () => {
    await rm(helperDir, { recursive: true, force: true });
    await removeFixtureRoot(root);
  });
  test("matches source setup failure output and points shellenv at the compiled binary", async () => {
    const binaryPath = join(root, "bin", "lando");
    await compileCliTo(binaryPath, { ...process.env, LANDO_CONTAINER_HELPER_DIR: helperDir });

    const commandEnv = {
      PATH: "/no-such-path",
      LANDO_PROVIDER: "podman",
      LANDO_TEST_PODMAN_SOCKET: join(root, "no-podman.sock"),
      LANDO_USER_CACHE_ROOT: join(root, "cache"),
      LANDO_USER_CONF_ROOT: join(root, "conf"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
    };
    const source = await runCommand([process.execPath, sourceCliPath, "setup"], coreRoot, commandEnv);
    const compiled = await runCommand([binaryPath, "setup"], coreRoot, commandEnv);
    const shellenv = await runCommand([binaryPath, "shellenv"], coreRoot, commandEnv);
    const sourceShellenv = await runCommand(
      [process.execPath, sourceCliPath, "shellenv"],
      coreRoot,
      commandEnv,
    );

    expect(compiled.exitCode).toBe(source.exitCode);
    expect(compiled.stdout).toBe(source.stdout);
    expect(normalizeSetupFailure(compiled.stderr)).toBe(normalizeSetupFailure(source.stderr));
    expect(shellenv.stdout).toContain(`LANDO_USER_DATA_ROOT='${commandEnv.LANDO_USER_DATA_ROOT}'`);
    const evaluatePath = (snippet: string) =>
      runCommand(["/bin/sh", "-c", `${snippet}\nprintf '%s' "$PATH"`], coreRoot, commandEnv);
    const [sourcePath, compiledPath] = await Promise.all([
      evaluatePath(sourceShellenv.stdout),
      evaluatePath(shellenv.stdout),
    ]);
    expect(sourcePath.exitCode).toBe(0);
    expect(compiledPath.exitCode).toBe(0);
    expect(sourcePath.stdout).toBe(`${commandEnv.LANDO_USER_DATA_ROOT}/bin:${commandEnv.PATH}`);
    expect(compiledPath.stdout).toBe(`${dirname(binaryPath)}:${commandEnv.PATH}`);

    expect(compiled.stderr).toContain(`LANDO_INSTALL_DIR="${dirname(binaryPath)}"`);
  }, 120_000);
});

import { FileSyncResolver } from "@lando/engine/plugins/file-sync-resolver";
