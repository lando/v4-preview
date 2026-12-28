import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type UpdateChecksumSignatureVerifier,
  type UpdateManifestFetcher,
  type UpdateManifestSignatureVerifier,
  UpdateMinimumVersionError,
  defaultFetchManifestBytes,
  resolveUpdateManifestUrl,
  update,
  updateChannelForVersion,
} from "@lando/engine/operations/update";
import { type UpdateChannel, UpdateManifestSchema } from "@lando/sdk/schema";
import { ProcessRunner, Telemetry } from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Cause, Effect, Exit, Schema } from "effect";
import { updateOptionsFromInput, updateSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/run.ts";

const encoder = new TextEncoder();

const noopTelemetry = Telemetry.of({
  enabled: false,
  record: () => Effect.void,
} satisfies typeof Telemetry.Service);

const noopProcessRunner = ProcessRunner.of({
  run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
  stream: () => {
    throw new Error("stream is not used by update manifest tests");
  },
  streamWithExit: () => {
    throw new Error("streamWithExit is not used by update manifest tests");
  },
} satisfies typeof ProcessRunner.Service);

const hex = "a".repeat(64);
let updateStateRoot = "";
const tempRoots: string[] = [];
const originalDataRoot = process.env.LANDO_USER_DATA_ROOT;
const ownedRoots: string[] = [];

beforeEach(async () => {
  updateStateRoot = await mkdtemp(join(tmpdir(), "lando-update-manifest-test-"));
});

afterEach(async () => {
  try {
    for (const root of ownedRoots.splice(0)) {
      expect(await readFile(join(root, "bin", "legacy-cli"), "utf8")).toBe("hostile-lando3");
      if (process.platform !== "win32") {
        expect((await stat(join(root, "bin", "legacy-cli"))).mode & 0o777).toBe(0o755);
      }
      expect(await Bun.file(join(root, "bin", "lando.bak")).exists()).toBe(false);
    }
  } finally {
    if (originalDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = originalDataRoot;
  }
  await rm(updateStateRoot, { recursive: true, force: true });
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeTempRoot = async (prefix: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
};

const manifestFor = (channel: UpdateChannel) => ({
  channel,
  latest: "4.2.0",
  released: "2026-06-17T00:00:00Z",
  minimum: "4.0.0-alpha.0",
  binaries: {
    "darwin-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-darwin-x64",
      sha256: hex,
      size: 1,
    },
    "darwin-arm64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-darwin-arm64",
      sha256: hex,
      size: 1,
    },
    "linux-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-linux-x64",
      sha256: hex,
      size: 1,
    },
    "linux-arm64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-linux-arm64",
      sha256: hex,
      size: 1,
    },
    "windows-x64": {
      url: "https://github.com/lando/lando/releases/download/v4.2.0/lando-windows-x64.exe",
      sha256: hex,
      size: 1,
    },
  },
  checksums: {
    url: "https://github.com/lando/lando/releases/download/v4.2.0/SHA256SUMS",
    signature: "https://github.com/lando/lando/releases/download/v4.2.0/SHA256SUMS.sig",
  },
  notes: "https://github.com/lando/lando/releases/tag/v4.2.0",
});

const manifestWithBinary = ({
  binarySha,
  binarySize,
  platform,
}: {
  readonly binarySha: string;
  readonly binarySize: number;
  readonly platform: keyof ReturnType<typeof manifestFor>["binaries"];
}) => {
  const manifest = manifestFor("stable");
  return {
    ...manifest,
    latest: "4.4.0",
    binaries: {
      ...manifest.binaries,
      [platform]: {
        ...manifest.binaries[platform],
        sha256: binarySha,
        size: binarySize,
      },
    },
  };
};

const bytes = (value: unknown): Uint8Array => encoder.encode(JSON.stringify(value));
const textBytes = (value: string): Uint8Array => encoder.encode(value);
const sha256 = (value: Uint8Array): string => createHash("sha256").update(value).digest("hex");

const seedOwnedBinary = async (root: string): Promise<string> => {
  const executablePath = join(root, "bin", "lando");
  await mkdir(dirname(executablePath), { recursive: true });
  await mkdir(join(root, "install"), { recursive: true });
  await writeFile(executablePath, "old-binary", { mode: 0o755 });
  await writeFile(join(root, "bin", "legacy-cli"), "hostile-lando3", { mode: 0o755 });
  await writeFile(
    join(root, "install", "record.json"),
    JSON.stringify({
      version: 1,
      data: {
        executable: {
          path: executablePath,
          builds: [{ sha256: sha256(textBytes("old-binary")), size: 10, version: "4.2.0" }],
        },
        shellProfiles: [{ path: join(root, ".bashrc"), blockSha256: "a".repeat(64) }],
      },
    }),
    { mode: 0o600 },
  );
  process.env.LANDO_USER_DATA_ROOT = root;
  ownedRoots.push(root);
  return executablePath;
};

const fetcherForManifest =
  (manifest: ReturnType<typeof manifestFor>, seen: string[] = []): UpdateManifestFetcher =>
  async (url) => {
    seen.push(url);
    if (url.endsWith(".sig")) return encoder.encode("signature");
    if (url.endsWith(".crt")) return encoder.encode("certificate");
    return bytes(manifest);
  };

const fetcherFor = (channel: UpdateChannel, seen: string[] = []): UpdateManifestFetcher =>
  fetcherForManifest(manifestFor(channel), seen);

const verifierFor = (): UpdateManifestSignatureVerifier => () => Effect.void;

const checksumVerifierFor = (): UpdateChecksumSignatureVerifier => () => Effect.void;

const fetcherForSelfUpdate =
  ({
    binaryBytes,
    checksumsText,
    manifest,
    seen = [],
  }: {
    readonly manifest: ReturnType<typeof manifestFor>;
    readonly binaryBytes: Uint8Array;
    readonly checksumsText: string;
    readonly seen?: string[];
  }): UpdateManifestFetcher =>
  async (url) => {
    seen.push(url);
    if (url.endsWith(".json")) return bytes(manifest);
    if (url.endsWith(".json.sig")) return textBytes("manifest-signature");
    if (url.endsWith(".json.crt")) return textBytes("manifest-certificate");
    if (url.endsWith("SHA256SUMS")) return textBytes(checksumsText);
    if (url.endsWith("SHA256SUMS.sig")) return textBytes("checksums-signature");
    if (url.endsWith("SHA256SUMS.crt")) return textBytes("checksums-certificate");
    if (Object.values(manifest.binaries).some((binary) => url === binary.url)) return binaryBytes;
    throw new Error(`unexpected fetch: ${url}`);
  };

const runUpdate = (options: Parameters<typeof update>[0]) =>
  update({ updateStatePath: join(updateStateRoot, "state.json"), ...options }).pipe(
    Effect.provideService(ProcessRunner, noopProcessRunner),
    Effect.provideService(Telemetry, noopTelemetry),
    Effect.provide(StateStoreLayer.layer),
  );

const failureTag = async (effect: Effect.Effect<unknown, unknown>): Promise<string | undefined> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag !== "Some") return undefined;
  const value = failure.value;
  return typeof value === "object" && value !== null && "_tag" in value
    ? String((value as { readonly _tag: unknown })._tag)
    : undefined;
};

const failureValue = async (effect: Effect.Effect<unknown, unknown>): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Cause.findErrorOption(exit.cause);
  return failure._tag === "Some" ? failure.value : undefined;
};

describe("update signed manifest", () => {
  test.each(["no-record", "digest-mismatch", "foreign-basename"] as const)(
    "refuses %s without touching either executable or creating staging files",
    async (reason) => {
      // Given a real installation whose ownership proof is absent or invalid.
      const root = await makeTempRoot("lando-self-update-refusal-");
      const executablePath = await seedOwnedBinary(root);
      const recordFile = join(root, "install", "record.json");
      switch (reason) {
        case "no-record":
          await rm(recordFile);
          break;
        case "digest-mismatch":
          await writeFile(executablePath, "bad-binary");
          break;
        case "foreign-basename": {
          const record = await Bun.file(recordFile).json();
          record.data.executable.path = join(root, "bin", "other-cli");
          await writeFile(recordFile, JSON.stringify(record));
          break;
        }
      }
      const before = await readFile(executablePath);
      const binaryBytes = textBytes("new-binary");
      const binarySha = sha256(binaryBytes);
      const manifest = manifestWithBinary({
        binarySha,
        binarySize: binaryBytes.length,
        platform: "linux-x64",
      });
      // When the production options select core replacement through the environment root.
      const failure = await failureValue(
        runUpdate({
          currentVersion: "4.2.0",
          selfUpdate: { platform: "linux", arch: "x64" },
          fetchManifestBytes: fetcherForSelfUpdate({
            manifest,
            binaryBytes,
            checksumsText: `${binarySha}  lando-linux-x64\n`,
          }),
          verifyManifestSignature: verifierFor(),
          verifyChecksumSignature: checksumVerifierFor(),
        }),
      );
      // Then the shared ownership module supplies the tagged refusal before mutation.
      expect(failure).toMatchObject({ _tag: "InstallOwnershipError", reason });
      expect(await readFile(executablePath)).toEqual(before);
      expect((await readdir(join(root, "bin"))).sort()).toEqual(["lando", "legacy-cli"]);
    },
  );

  test("dry-run with no install record succeeds without replacing either executable", async () => {
    // Given an unrecorded binary next to a hostile Lando 3 sibling.
    const root = await makeTempRoot("lando-self-update-dry-run-");
    const executablePath = await seedOwnedBinary(root);
    const recordFile = join(root, "install", "record.json");
    await rm(recordFile);
    // When dry-run takes the real self-update options path.
    const result = await Effect.runPromise(
      runUpdate({
        currentVersion: "4.0.0",
        dryRun: true,
        selfUpdate: {},
        fetchManifestBytes: fetcherFor("stable"),
        verifyManifestSignature: verifierFor(),
      }),
    );
    // Then ownership is not consulted and no binary or record is mutated.
    expect(result).toMatchObject({ updatedCore: false, updatedPlugins: [], coreUpdateAvailable: true });
    expect(await readFile(executablePath, "utf8")).toBe("old-binary");
    expect(await Bun.file(recordFile).exists()).toBe(false);
    expect((await readdir(join(root, "bin"))).sort()).toEqual(["lando", "legacy-cli"]);
  });

  test("resolves stable, next, and dev channel manifest URLs", () => {
    expect(resolveUpdateManifestUrl("stable")).toBe("https://update.lando.dev/v4/stable.json");
    expect(resolveUpdateManifestUrl("next")).toBe("https://update.lando.dev/v4/next.json");
    expect(resolveUpdateManifestUrl("dev")).toBe("https://update.lando.dev/v4/dev.json");
  });

  test("derives the default update channel from the current binary version", () => {
    expect(updateChannelForVersion("4.0.0-dev")).toBe("dev");
    expect(updateChannelForVersion("4.0.0-dev.7")).toBe("dev");
    expect(updateChannelForVersion("4.0.0-alpha.3")).toBe("stable");
    expect(updateChannelForVersion("4.0.0-next.2")).toBe("next");
    expect(updateChannelForVersion("4.0.0-beta.2")).toBe("stable");
    expect(updateChannelForVersion("4.0.0-rc.1")).toBe("next");
    expect(updateChannelForVersion("v4.0.0-beta.2")).toBe("stable");
    expect(updateChannelForVersion("4.0.0-development.1")).toBe("stable");
    expect(updateChannelForVersion("4.0.0-alphabet.1")).toBe("stable");
    expect(updateChannelForVersion("4.0.0-preview.alpha.1")).toBe("stable");
    expect(updateChannelForVersion("4.0.0")).toBe("stable");
  });

  test("UpdateManifestSchema validates platform entries, checksums, signatures, and channel", () => {
    const decoded = Schema.decodeUnknownSync(UpdateManifestSchema)(manifestFor("stable"), {
      onExcessProperty: "error",
    });

    expect(decoded.binaries["linux-x64"].sha256).toBe(hex);
    expect(decoded.checksums.signature).toBe(
      "https://github.com/lando/lando/releases/download/v4.2.0/SHA256SUMS.sig",
    );
    expect(() =>
      Schema.decodeUnknownSync(UpdateManifestSchema)({
        ...manifestFor("stable"),
        checksums: { url: "https://github.com/lando/lando/releases/download/v4.2.0/SHA256SUMS" },
      }),
    ).toThrow();
  });

  test("fetches the manifest plus sibling signature and certificate for each requested channel", async () => {
    for (const channel of ["stable", "next", "dev"] as const) {
      const fetched: string[] = [];
      await Effect.runPromise(
        runUpdate({
          channel,
          currentVersion: "4.0.0",
          dryRun: true,
          fetchManifestBytes: fetcherFor(channel, fetched),
          verifyManifestSignature: verifierFor(),
        }),
      );
      expect(fetched).toEqual([
        `https://update.lando.dev/v4/${channel}.json`,
        `https://update.lando.dev/v4/${channel}.json.sig`,
        `https://update.lando.dev/v4/${channel}.json.crt`,
      ]);
    }
  });

  test("uses the current binary channel when no channel flag is passed", async () => {
    const fetched: string[] = [];

    await Effect.runPromise(
      runUpdate({
        currentVersion: "4.0.0-next.4",
        dryRun: true,
        fetchManifestBytes: fetcherFor("next", fetched),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(fetched).toEqual([
      "https://update.lando.dev/v4/next.json",
      "https://update.lando.dev/v4/next.json.sig",
      "https://update.lando.dev/v4/next.json.crt",
    ]);
  });

  test("verifies the sibling signature and certificate before parsing or trusting manifest fields", async () => {
    const order: string[] = [];
    const fetchManifestBytes: UpdateManifestFetcher = async (url) => {
      order.push(`fetch:${url}`);
      if (url.endsWith(".crt")) return encoder.encode("certificate");
      return url.endsWith(".sig") ? encoder.encode("signature") : encoder.encode("not json");
    };
    const verifyManifestSignature: UpdateManifestSignatureVerifier = () =>
      Effect.sync(() => {
        order.push("verify");
      });

    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.0.0",
        fetchManifestBytes,
        verifyManifestSignature,
      }),
    );

    expect(tag).toBe("UpdateNetworkError");
    expect(order).toEqual([
      "fetch:https://update.lando.dev/v4/stable.json",
      "fetch:https://update.lando.dev/v4/stable.json.sig",
      "fetch:https://update.lando.dev/v4/stable.json.crt",
      "verify",
    ]);
  });

  test("signature verification failure stops before manifest schema trust", async () => {
    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.0.0",
        fetchManifestBytes: async (url) =>
          url.endsWith(".sig")
            ? encoder.encode("bad")
            : encoder.encode(url.endsWith(".crt") ? "cert" : "not json"),
        verifyManifestSignature: () => Effect.fail(new Error("bad signature")),
      }),
    );

    expect(tag).toBe("UpdateSignatureVerificationError");
  });

  test("minimum blocks auto-update and carries manual remediation", async () => {
    const exit = await Effect.runPromiseExit(
      runUpdate({
        channel: "stable",
        currentVersion: "3.9.0",
        fetchManifestBytes: fetcherFor("stable"),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some" && failure.value instanceof UpdateMinimumVersionError) {
        const minimumFailure = failure.value;
        expect(minimumFailure.message).toContain("Manual update is required");
        expect(minimumFailure.remediation).toContain("official installer");
        expect(minimumFailure.remediation).toContain("GitHub Releases");
      }
    }
  });

  test("minimum blocks prerelease current binaries against release minimums", async () => {
    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.0.0-beta.1",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), minimum: "4.0.0" }),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(tag).toBe("UpdateMinimumVersionError");
  });

  test("minimum checks strip an optional v version prefix", async () => {
    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "v4.0.0-beta.1",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), minimum: "4.0.0" }),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(tag).toBe("UpdateMinimumVersionError");
  });

  test("minimum follows SemVer prerelease precedence", async () => {
    const cases = [
      { currentVersion: "4.0.0-alpha.1", minimum: "4.0.0-alpha.2", allowed: false },
      { currentVersion: "4.0.0-alpha.10", minimum: "4.0.0-alpha.2", allowed: true },
      { currentVersion: "4.0.0-alpha.1", minimum: "4.0.0-alpha.beta", allowed: false },
      { currentVersion: "4.0.0-alpha.beta", minimum: "4.0.0-alpha.1", allowed: true },
      { currentVersion: "4.0.0-alpha.1", minimum: "4.0.0-alpha.1.1", allowed: false },
      { currentVersion: "4.0.0-alpha.1.1", minimum: "4.0.0-alpha.1", allowed: true },
      { currentVersion: "4.0.0-beta.1", minimum: "4.0.0-alpha.9", allowed: true },
      { currentVersion: "4.0.0-rc.1", minimum: "4.0.0-beta.9", allowed: true },
      { currentVersion: "4.0.0", minimum: "4.0.0-rc.9", allowed: true },
      { currentVersion: "4.0.0-alpha.1+build.2", minimum: "4.0.0-alpha.1", allowed: true },
      { currentVersion: "4.0.0+build.2", minimum: "4.0.0+build.1", allowed: true },
    ];

    for (const { allowed, currentVersion, minimum } of cases) {
      const tag = await failureTag(
        runUpdate({
          channel: "stable",
          currentVersion,
          dryRun: true,
          fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), minimum }),
          verifyManifestSignature: verifierFor(),
        }),
      );

      expect({ currentVersion, minimum, tag }).toEqual({
        currentVersion,
        minimum,
        tag: allowed ? undefined : "UpdateMinimumVersionError",
      });
    }
  });

  test("refuses signed manifests that would downgrade the current binary", async () => {
    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.3.0",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.2.0" }),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(tag).toBe("UpdateDowngradeError");
  });

  test("allows equal and newer signed manifest versions", async () => {
    for (const latest of ["4.2.0", "4.2.1", "4.3.0-beta.1"] as const) {
      await Effect.runPromise(
        runUpdate({
          channel: "stable",
          currentVersion: "4.2.0",
          dryRun: true,
          fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest }),
          verifyManifestSignature: verifierFor(),
        }),
      );
    }
  });

  test("refuses signed manifest replay after a newer channel manifest was observed", async () => {
    const updateStatePath = join(updateStateRoot, "replay-state.json");

    await Effect.runPromise(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: false,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.4.0" }),
        updateStatePath,
        verifyManifestSignature: verifierFor(),
      }),
    );

    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.3.0" }),
        updateStatePath,
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(tag).toBe("UpdateManifestReplayError");
  });

  test("manifest replay floor lives under userData and survives user cache deletion", async () => {
    const root = await makeTempRoot("lando-manifest-durable-");
    const cache = join(root, "cache");
    const data = join(root, "data");
    await mkdir(cache, { recursive: true });
    await mkdir(data, { recursive: true });
    await writeFile(join(cache, "disposable"), "scratch");
    const previousCache = process.env.LANDO_USER_CACHE_ROOT;
    const previousData = process.env.LANDO_USER_DATA_ROOT;
    process.env.LANDO_USER_CACHE_ROOT = cache;
    process.env.LANDO_USER_DATA_ROOT = data;
    const withDefaultStatePath = (options: Parameters<typeof update>[0]) =>
      // Omit updateStatePath so the production default (userData) is exercised.
      update(options).pipe(
        Effect.provideService(ProcessRunner, noopProcessRunner),
        Effect.provideService(Telemetry, noopTelemetry),
        Effect.provide(StateStoreLayer.layer),
      );
    try {
      await Effect.runPromise(
        withDefaultStatePath({
          channel: "stable",
          currentVersion: "4.2.0",
          dryRun: false,
          fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.4.0" }),
          verifyManifestSignature: verifierFor(),
        }),
      );
      await rm(cache, { recursive: true, force: true });

      const tag = await failureTag(
        withDefaultStatePath({
          channel: "stable",
          currentVersion: "4.2.0",
          dryRun: true,
          fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.3.0" }),
          verifyManifestSignature: verifierFor(),
        }),
      );
      expect(tag).toBe("UpdateManifestReplayError");
    } finally {
      if (previousCache === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
      else process.env.LANDO_USER_CACHE_ROOT = previousCache;
      if (previousData === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
      else process.env.LANDO_USER_DATA_ROOT = previousData;
    }
  });

  test("malformed global config prevents selecting the default replay state path", async () => {
    const root = await makeTempRoot("lando-manifest-invalid-config-");
    const path = join(root, "config.yml");
    await writeFile(path, "notes:\n\tinvalid: not a root\n");
    const previousConf = process.env.LANDO_USER_CONF_ROOT;
    const previousData = process.env.LANDO_USER_DATA_ROOT;
    process.env.LANDO_USER_CONF_ROOT = root;
    delete process.env.LANDO_USER_DATA_ROOT;
    try {
      const result = await failureValue(
        update({ dryRun: true }).pipe(
          Effect.provideService(ProcessRunner, noopProcessRunner),
          Effect.provideService(Telemetry, noopTelemetry),
        ),
      );
      expect(result).toMatchObject({
        _tag: "ConfigError",
        path,
        remediation: expect.stringContaining("Edit"),
      });
    } finally {
      if (previousConf === undefined) delete process.env.LANDO_USER_CONF_ROOT;
      else process.env.LANDO_USER_CONF_ROOT = previousConf;
      if (previousData === undefined) delete process.env.LANDO_USER_DATA_ROOT;
      else process.env.LANDO_USER_DATA_ROOT = previousData;
    }
  });

  test("dry-run verifies the signed manifest without persisting replay state", async () => {
    const updateStatePath = join(updateStateRoot, "dry-run-state.json");

    const result = await Effect.runPromise(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.4.0" }),
        updateStatePath,
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(result.updatedCore).toBe(false);
    await expect(readFile(updateStatePath, "utf8")).rejects.toThrow();
  });

  test("normal update verification persists replay state and reports core update intent", async () => {
    const updateStatePath = join(updateStateRoot, "normal-state.json");

    const result = await Effect.runPromise(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: false,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.4.0" }),
        updateStatePath,
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(result).toMatchObject({ updatedCore: false, coreUpdateAvailable: true, toVersion: "4.4.0" });
    expect(JSON.parse(await readFile(updateStatePath, "utf8"))).toEqual({
      version: 2,
      data: { stable: { latest: "4.4.0" } },
    });
  });

  test("normal update verification preserves the previous failure while refreshing replay state", async () => {
    const updateStatePath = join(updateStateRoot, "normal-state-with-failure.json");
    await writeFile(
      updateStatePath,
      `${JSON.stringify(
        {
          version: 1,
          data: {
            stable: {
              latest: "4.3.0",
              lastFailure: {
                category: "launch_probe_failure",
                targetVersion: "4.3.0",
                platform: "linux-x64",
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    const result = await Effect.runPromise(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: false,
        fetchManifestBytes: fetcherForManifest({ ...manifestFor("stable"), latest: "4.4.0" }),
        updateStatePath,
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(result).toMatchObject({ updatedCore: false, coreUpdateAvailable: true, toVersion: "4.4.0" });
    expect(JSON.parse(await readFile(updateStatePath, "utf8"))).toEqual({
      version: 2,
      data: {
        stable: {
          latest: "4.4.0",
          lastFailure: {
            category: "launch_probe_failure",
            targetVersion: "4.3.0",
            platform: "linux-x64",
          },
        },
      },
    });
  });

  test("POSIX self-update fails before probe or rename when the binary checksum does not match", async () => {
    const root = await makeTempRoot("lando-self-update-checksum-");
    const executablePath = await seedOwnedBinary(root);

    const binaryBytes = textBytes("tampered-binary");
    const manifest = manifestWithBinary({
      binarySha: "b".repeat(64),
      binarySize: binaryBytes.byteLength,
      platform: "linux-x64",
    });
    const probeCommands: string[] = [];
    const processRunner = ProcessRunner.of({
      run: (input: Parameters<typeof ProcessRunner.Service.run>[0]) =>
        Effect.sync(() => {
          probeCommands.push(input.cmd);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
      stream: noopProcessRunner.stream,
      streamWithExit: noopProcessRunner.streamWithExit,
    } satisfies typeof ProcessRunner.Service);

    const tag = await failureTag(
      update({
        channel: "stable",
        currentVersion: "4.2.0",
        fetchManifestBytes: fetcherForSelfUpdate({
          manifest,
          binaryBytes,
          checksumsText: `${"a".repeat(64)}  ./dist/lando-linux-x64\n`,
        }),
        selfUpdate: {},
        updateStatePath: join(root, "state.json"),
        verifyChecksumSignature: checksumVerifierFor(),
        verifyManifestSignature: verifierFor(),
      }).pipe(
        Effect.provideService(ProcessRunner, processRunner),
        Effect.provideService(Telemetry, noopTelemetry),
      ),
    );

    expect(tag).toBe("UpdateChecksumVerificationError");
    expect(await readFile(executablePath, "utf8")).toBe("old-binary");
    await expect(readFile(`${executablePath}.bak`, "utf8")).rejects.toThrow();
    expect(probeCommands).toEqual([]);
  });

  test("POSIX self-update fails before probe or rename when checksum signature verification fails", async () => {
    const root = await makeTempRoot("lando-self-update-signature-");
    const executablePath = await seedOwnedBinary(root);

    const binaryBytes = textBytes("new-binary");
    const binarySha = sha256(binaryBytes);
    const manifest = manifestWithBinary({
      binarySha,
      binarySize: binaryBytes.byteLength,
      platform: "linux-x64",
    });
    const probeCommands: string[] = [];
    const processRunner = ProcessRunner.of({
      run: (input: Parameters<typeof ProcessRunner.Service.run>[0]) =>
        Effect.sync(() => {
          probeCommands.push(input.cmd);
          return { exitCode: 0, stdout: "", stderr: "" };
        }),
      stream: noopProcessRunner.stream,
      streamWithExit: noopProcessRunner.streamWithExit,
    } satisfies typeof ProcessRunner.Service);

    const tag = await failureTag(
      update({
        channel: "stable",
        currentVersion: "4.2.0",
        fetchManifestBytes: fetcherForSelfUpdate({
          manifest,
          binaryBytes,
          checksumsText: `${binarySha}  ./dist/lando-linux-x64\n`,
        }),
        selfUpdate: {},
        updateStatePath: join(root, "state.json"),
        verifyChecksumSignature: () => Effect.fail(new Error("bad signature")),
        verifyManifestSignature: verifierFor(),
      }).pipe(
        Effect.provideService(ProcessRunner, processRunner),
        Effect.provideService(Telemetry, noopTelemetry),
      ),
    );

    expect(tag).toBe("UpdateChecksumSignatureVerificationError");
    expect(await readFile(executablePath, "utf8")).toBe("old-binary");
    await expect(readFile(`${executablePath}.bak`, "utf8")).rejects.toThrow();
    expect(probeCommands).toEqual([]);
  });

  test("rejects placeholder binary entries after signed manifest verification", async () => {
    const manifest = manifestFor("stable");

    const tag = await failureTag(
      runUpdate({
        channel: "stable",
        currentVersion: "4.2.0",
        dryRun: true,
        fetchManifestBytes: fetcherForManifest({
          ...manifest,
          binaries: Object.fromEntries(
            Object.entries(manifest.binaries).map(([platformId, binary]) => [
              platformId,
              { ...binary, sha256: "0".repeat(64), size: 0 },
            ]),
          ) as ReturnType<typeof manifestFor>["binaries"],
        }),
        verifyManifestSignature: verifierFor(),
      }),
    );

    expect(tag).toBe("UpdateNetworkError");
  });

  test("source and compiled input helpers map update flags identically", () => {
    const cliSelfUpdate = { selfUpdate: {} };
    expect(updateOptionsFromInput({ flags: { channel: "next", "dry-run": true } })).toEqual({
      channel: "next",
      dryRun: true,
      ...cliSelfUpdate,
    });
    expect(updateOptionsFromInput({ flags: { "dry-run": true } })).toEqual({
      dryRun: true,
      ...cliSelfUpdate,
    });
    expect(updateOptionsFromInput({ flags: { only: "plugins" } })).toEqual({
      dryRun: false,
      only: "plugins",
      ...cliSelfUpdate,
    });
    expect(
      updateOptionsFromInput(compiledCommandInputFromArgv("meta:update", ["--channel=dev", "--dry-run"])),
    ).toEqual({
      channel: "dev",
      dryRun: true,
      ...cliSelfUpdate,
    });
    expect(
      updateSpec.completion?.(
        { updatedCore: false, updatedPlugins: [], hasFailures: true },
        { args: {}, flags: {}, argv: [] },
      ),
    ).toEqual({ ok: false, exitCode: 1 });
  });

  test("renders the update result through the command spec", () => {
    // Given
    const result = { updatedCore: false, updatedPlugins: [] };

    // When
    const rendered = updateSpec.render?.(result);

    // Then
    expect(rendered).toBe("core: unchanged");
  });
});

describe("defaultFetchManifestBytes", () => {
  test("rejects non-https sources by routing through the Downloader scheme gate", async () => {
    const server = Bun.serve({
      fetch: () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      await expect(
        defaultFetchManifestBytes(`http://127.0.0.1:${server.port}/stable.json`),
      ).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });
});
