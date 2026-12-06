import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { UpdateManifestSchema } from "@lando/sdk/schema";
import { Schema } from "effect";
import { buildUpdateManifest, updateChannelForReleaseVersion } from "../../../scripts/build-update-manifest";
import { checkDeprecationReleaseGate } from "../../../scripts/check-deprecations";
import { CI_PLATFORMS } from "../../../scripts/ci-platforms";
import {
  isPlaceholderCoreVersion,
  resolveCompiledBinaryVersion,
} from "../../../scripts/compiled-binary-version.ts";
import { releasePackageNames } from "../../../scripts/prepare-npm-dev-packages";
import {
  RELEASE_STAGES,
  ReleaseStageError,
  redactReleaseCommand,
  runRelease,
} from "../../../scripts/release";
import { generateReleaseSboms } from "../../../scripts/release-sbom";
import { stubContainerHelperDir } from "../build/fixtures/container-helper-stubs.ts";

type ReleaseStage = (typeof RELEASE_STAGES)[number];

const passingDeprecationGate = async () => ({ ok: true as const, offenders: [] });

const passingManifestGate = async () => ({ ok: true as const, violations: [] });

const withReleaseFixtureRoot = async (run: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-release-deprecations-"));
  try {
    await writeFixtureFile(root, "core/container-helper/dist/licenses/go/LICENSE", "fixture Go license\n");
    await writeFixtureFile(
      root,
      "core/container-helper/dist/licenses/go/files.json",
      '["licenses/go/LICENSE"]',
    );
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const writeFixtureFile = async (root: string, path: string, content: string): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
};

const writeInstallerPublishFixtureFiles = async (root: string): Promise<void> => {
  await writeFixtureFile(root, "scripts/install.sh", "#!/bin/sh\n");
  await writeFixtureFile(root, "scripts/install.ps1", "Write-Output 'install'\n");
  await writeFixtureFile(root, "scripts/install/trust/lando-release-gpg.asc", "fixture gpg root\n");
  await writeFixtureFile(root, "scripts/install/trust/lando-release-cosign.pub", "fixture cosign root\n");
};

const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");

const releaseStage = (id: string): ReleaseStage => {
  const stage = RELEASE_STAGES.find((candidate) => candidate.id === id);
  expect(stage).toBeDefined();
  if (stage === undefined) throw new Error(`missing release stage ${id}`);
  return stage;
};

const withFixtureCwd = async <T>(root: string, run: () => Promise<T>): Promise<T> => {
  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    return await run();
  } finally {
    process.chdir(previousCwd);
  }
};

describe("release orchestrator", () => {
  const localRehearsalEnv = { LOCAL_REHEARSAL: "1" };
  const libraryPublishEnv = { LANDO_RELEASE_NPM_TOKEN: "token" };
  const manifestSigningEnv = {
    LANDO_RELEASE_GPG_KEY: "key",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request",
  };
  const manifestGpgOnlyEnv = {
    LANDO_RELEASE_GPG_KEY: "key",
  };
  const provenanceSigningEnv = {
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request",
    GITHUB_REF: "refs/tags/v4.0.0-beta.1",
    GITHUB_REPOSITORY: "lando/v4-preview",
    GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
    GITHUB_WORKFLOW_REF: "lando/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0-beta.1",
  };
  const windowsSigningEnv = {
    LANDO_RELEASE_WINDOWS_CERTIFICATE: "certs/windows-release.pfx",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request",
  };
  const macosSigningEnv = {
    LANDO_RELEASE_SIGNING_IDENTITY: "Developer ID Application: Example",
    LANDO_RELEASE_APPLE_KEYCHAIN_PROFILE: "lando-release",
  };

  test("defines and runs all release stages in the required fixed order", async () => {
    const observed: Array<string> = [];
    const observeStage = (stageId: string): void => {
      if (observed.at(-1) !== stageId) observed.push(stageId);
    };

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "all",
      env: localRehearsalEnv,
      runner: {
        spawn: async ({ stageId }) => {
          observeStage(stageId);
        },
        shell: async ({ stageId }) => {
          observeStage(stageId);
        },
      },
      logger: (line) => {
        const skippedStage = line.match(
          /^\[release\] (?:warning LOCAL_REHEARSAL=1: )?skip (\d+-[a-z-]+)/,
        )?.[1];
        if (skippedStage) observeStage(skippedStage);
      },
    });

    expect(RELEASE_STAGES.map((stage) => stage.id)).toEqual([
      "1-codegen",
      "2-container-helper",
      "3-typecheck",
      "4-lint-format",
      "5-test-gates",
      "6-schema-artifacts",
      "7-library-bundle",
      "8-compile",
      "9-strip",
      "10-sign",
      "11-notarize",
      "12-manifest",
      "13-provenance-sbom",
      "14-publish",
    ]);
    expect(observed).toEqual(RELEASE_STAGES.map((stage) => stage.id));
  });

  test.each([undefined, ""])(
    "builds container helpers when the prebuilt directory is %p",
    async (helperDir) => {
      // Given a release without prebuilt helpers.
      const commands: ReadonlyArray<string>[] = [];
      const stage = releaseStage("2-container-helper");

      // When the helper stage runs.
      await stage.run({
        target: "all",
        env: { LANDO_CONTAINER_HELPER_DIR: helperDir },
        localRehearsal: false,
        runner: {
          spawn: async ({ cmd }) => {
            commands.push(cmd);
          },
          shell: async () => {
            throw new Error("unexpected shell command");
          },
        },
        logger: () => {},
        now: () => 0,
      });

      // Then Go checks and both Linux builds run through the Lando builder script.
      expect(commands).toEqual([["bun", "run", "scripts/build-container-helper.ts", "--test"]]);
    },
  );

  test("skips the container helper build and logs the prebuilt directory when supplied", async () => {
    // Given helpers downloaded from CI for the release commit.
    const commands: ReadonlyArray<string>[] = [];
    const logs: string[] = [];
    const helperDir = await stubContainerHelperDir();

    // When the helper stage runs with the artifact directory.
    await releaseStage("2-container-helper").run({
      target: "library",
      env: { LANDO_CONTAINER_HELPER_DIR: helperDir },
      localRehearsal: false,
      runner: {
        spawn: async ({ cmd }) => {
          commands.push(cmd);
        },
        shell: async () => {
          throw new Error("unexpected shell command");
        },
      },
      logger: (line) => {
        logs.push(line);
      },
      now: () => 0,
    });

    // Then no build runs and the selected artifact location is visible.
    expect(commands).toEqual([]);
    expect(logs).toEqual([
      `[release] skip 2-container-helper build (using prebuilt helpers from ${helperDir})`,
    ]);
    await rm(helperDir, { recursive: true, force: true });
  });

  test("reports actionable remediation when the container helper build fails", async () => {
    // Given a builder failure.
    const failure = new Error("provider unavailable");

    // When release preparation reaches the helper stage.
    const release = runRelease({
      throughStage: "2-container-helper",
      env: {},
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      runner: {
        spawn: async ({ stageId }) => {
          if (stageId === "2-container-helper") throw failure;
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    // Then the stage boundary preserves the cause and recovery instructions.
    await expect(release).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "2-container-helper",
      artifactFamily: "binary+library",
      commandSummary: "bun run scripts/build-container-helper.ts --test",
      remediation: releaseStage("2-container-helper").remediation,
      cause: failure,
    });
  });

  test("halts on the first failed stage with a tagged release error", async () => {
    const observed: Array<string> = [];

    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "all",
        env: localRehearsalEnv,
        runner: {
          spawn: async ({ stageId }) => {
            observed.push(stageId);
            if (stageId === "5-test-gates") throw new Error("boom");
          },
          shell: async ({ stageId }) => {
            observed.push(stageId);
          },
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "5-test-gates",
      artifactFamily: "binary+library",
      commandSummary: "bun --no-orphans test",
      remediation: "Fix the failed release stage and rerun scripts/release.ts from a clean tree.",
    });

    expect(observed).toEqual([
      "1-codegen",
      "2-container-helper",
      "3-typecheck",
      "4-lint-format",
      "5-test-gates",
    ]);
  });

  test("blocks the release when the runtime-bundle manifest gate reports violations", async () => {
    const observed: Array<string> = [];

    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: async () => ({
          ok: false,
          violations: [{ key: "linux-x64", message: "sizeBytes must be a positive integer, got 0" }],
        }),
        target: "all",
        env: localRehearsalEnv,
        runner: {
          spawn: async ({ stageId }) => {
            observed.push(stageId);
          },
          shell: async ({ stageId }) => {
            observed.push(stageId);
          },
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "runtime-bundle-manifest-gate",
      commandSummary: "bun run check:runtime-bundle-manifest",
    });

    expect(observed).toEqual(["1-codegen"]);
  });

  test("the default manifest gate accepts the committed manifest", async () => {
    const observed: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      // Intentionally no manifestGate override: exercise the real default gate.
      target: "all",
      throughStage: "3-typecheck",
      env: localRehearsalEnv,
      runner: {
        spawn: async ({ stageId }) => {
          observed.push(stageId);
        },
        shell: async ({ stageId }) => {
          observed.push(stageId);
        },
      },
      logger: () => {},
      now: () => 0,
    });

    expect(observed).toEqual(["1-codegen", "2-container-helper", "3-typecheck"]);
  });

  test("uses spawn for argv-precise stages and shell for shell-shaped manifest work", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];
    const shellStages: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "library",
      throughStage: "12-manifest",
      env: {
        ...manifestSigningEnv,
      },
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async ({ stageId, script }) => {
          shellStages.push(`${stageId}:${script}`);
        },
      },
      logger: () => {},
      now: () => 0,
    });

    expect(spawnStages).toContainEqual({ stageId: "1-codegen", cmd: ["bun", "run", "scripts/codegen.ts"] });
    expect(spawnStages.filter(({ stageId }) => stageId === "7-library-bundle")).toEqual([
      { stageId: "7-library-bundle", cmd: ["bun", "install", "--frozen-lockfile", "--os=*", "--cpu=*"] },
      ...releasePackageNames.map((packageName) => ({
        stageId: "7-library-bundle",
        cmd: ["bun", "run", `--filter=${packageName}`, "build"],
      })),
      {
        stageId: "7-library-bundle",
        cmd: ["bun", "run", "scripts/check-compiled-binary-notices.ts", "--core-dist"],
      },
    ]);
    expect(spawnStages).not.toContainEqual({ stageId: "7-library-bundle", cmd: ["bun", "run", "build"] });
    expect(shellStages.some((entry) => entry.startsWith("12-manifest:mkdir -p dist"))).toBe(true);
    expect(shellStages.some((entry) => entry.includes("gpg --batch"))).toBe(true);
    expect(shellStages.some((entry) => entry.startsWith("1-codegen:"))).toBe(false);
  });

  test("stage 5 regenerates schema artifacts through the schema snapshot codegen command", async () => {
    // Given
    const commands: Array<{ readonly stageId: string; readonly cmd: ReadonlyArray<string> }> = [];

    // When
    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "all",
      throughStage: "6-schema-artifacts",
      env: localRehearsalEnv,
      runner: {
        spawn: async ({ stageId, cmd }) => {
          commands.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    // Then
    expect(commands).toContainEqual({
      stageId: "6-schema-artifacts",
      cmd: ["bun", "run", "codegen:schema-snapshot"],
    });
  });

  test("stage 5 emits no schema artifact skip log", async () => {
    // Given
    const logs: string[] = [];

    // When
    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "all",
      throughStage: "6-schema-artifacts",
      env: localRehearsalEnv,
      runner: {
        spawn: async () => {},
        shell: async () => {},
      },
      logger: (line) => logs.push(line),
    });

    // Then
    expect(logs.some((line) => line.includes("skip 6-schema-artifacts"))).toBe(false);
  });

  test("stage 5 schema regeneration runs before library bundle, compile, and publish", async () => {
    // Given
    const observed: string[] = [];
    const observe = (stageId: string): void => {
      if (observed.at(-1) !== stageId) observed.push(stageId);
    };

    // When
    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "all",
      throughStage: "8-compile",
      env: localRehearsalEnv,
      runner: {
        spawn: async ({ stageId }) => observe(stageId),
        shell: async ({ stageId }) => observe(stageId),
      },
      logger: () => {},
    });

    // Then
    expect(
      observed.filter((stageId) => ["6-schema-artifacts", "7-library-bundle", "8-compile"].includes(stageId)),
    ).toEqual(["6-schema-artifacts", "7-library-bundle", "8-compile"]);
    expect(RELEASE_STAGES.findIndex(({ id }) => id === "6-schema-artifacts")).toBeLessThan(
      RELEASE_STAGES.findIndex(({ id }) => id === "14-publish"),
    );
  });

  test("skips artifact-family stages without changing stage order", async () => {
    const logs: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      env: localRehearsalEnv,
      runner: {
        spawn: async ({ stageId }) => {
          logs.push(`run:${stageId}`);
        },
        shell: async ({ stageId }) => {
          logs.push(`run:${stageId}`);
        },
      },
      logger: (line) => logs.push(line),
    });

    expect(logs.filter((line) => line.startsWith("[release] skip 7-library-bundle"))).toHaveLength(1);
    expect(
      logs.filter((line) => line.startsWith("[release] warning LOCAL_REHEARSAL=1: skip 14-publish")),
    ).toHaveLength(1);
    expect(logs).not.toContain("run:14-publish");
    const binaryStageOutcomes = logs
      .map(
        (line) =>
          line.match(/^run:(.+)$/)?.[1] ??
          line.match(/^\[release\] (?:warning LOCAL_REHEARSAL=1: )?skip (\d+-[a-z-]+)/)?.[1],
      )
      .filter((stageId): stageId is string => stageId !== undefined)
      .filter((stageId) => RELEASE_STAGES.some((stage) => stage.id === stageId && stage.forBinary))
      .filter((stageId, index, stageIds) => stageIds.indexOf(stageId) === index);
    expect(binaryStageOutcomes).toEqual(
      RELEASE_STAGES.filter((stage) => stage.forBinary).map((stage) => stage.id),
    );
  });

  test("builds a schema-valid update manifest for every release platform", async () => {
    expect(updateChannelForReleaseVersion("4.0.0-dev.7")).toBe("dev");
    expect(updateChannelForReleaseVersion("4.0.0-alpha.2")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0-next.2")).toBe("next");
    expect(updateChannelForReleaseVersion("4.0.0-beta.2")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0-rc.1")).toBe("next");
    expect(updateChannelForReleaseVersion("v4.0.0-beta.2")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0-development.1")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0-alphabet.1")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0-preview.alpha.1")).toBe("stable");
    expect(updateChannelForReleaseVersion("4.0.0")).toBe("stable");

    await withReleaseFixtureRoot(async (root) => {
      await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");

      await withFixtureCwd(root, async () => {
        const manifest = await buildUpdateManifest({
          version: "4.0.0-next.2",
          released: "2026-06-17T12:00:00.000Z",
          minimum: "4.0.0-alpha.1",
          distDir: "dist",
          repository: "lando/v4-preview",
          allowMissingBinaries: true,
        });
        const decoded = Schema.decodeUnknownSync(UpdateManifestSchema)(manifest, {
          onExcessProperty: "error",
        });

        expect(decoded.channel).toBe("next");
        expect(decoded.latest).toBe("4.0.0-next.2");
        expect(decoded.minimum).toBe("4.0.0-alpha.1");
        expect(Object.keys(decoded.binaries).sort()).toEqual(
          CI_PLATFORMS.filter((platform) => platform.id !== "windows-arm64")
            .map((platform) => platform.id)
            .sort(),
        );
        expect(decoded.binaries["linux-x64"]).toEqual({
          url: "https://github.com/lando/v4-preview/releases/download/v4.0.0-next.2/lando-linux-x64",
          sha256: sha256Text("linux-x64 artifact"),
          size: "linux-x64 artifact".length,
        });
        expect(decoded.binaries["windows-x64"].sha256).toBe("0".repeat(64));
        expect(decoded.binaries["windows-x64"].size).toBe(0);
        expect(decoded.checksums).toEqual({
          url: "https://github.com/lando/v4-preview/releases/download/v4.0.0-next.2/SHA256SUMS",
          signature: "https://github.com/lando/v4-preview/releases/download/v4.0.0-next.2/SHA256SUMS.sig",
        });
        expect(decoded.notes).toBe("https://github.com/lando/v4-preview/releases/tag/v4.0.0-next.2");
      });
    });
  });

  test("update manifest generation fails on missing release binaries unless explicitly allowed", async () => {
    await withReleaseFixtureRoot(async (root) => {
      await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");

      await withFixtureCwd(root, async () => {
        await expect(
          buildUpdateManifest({
            version: "4.0.0-beta.2",
            released: "2026-06-17T12:00:00.000Z",
            distDir: "dist",
          }),
        ).rejects.toThrow();
      });
    });
  });

  test("exposes the required artifact-family stage split", () => {
    expect(RELEASE_STAGES.filter((stage) => stage.forBinary).map((stage) => stage.id)).toEqual([
      "1-codegen",
      "2-container-helper",
      "3-typecheck",
      "4-lint-format",
      "5-test-gates",
      "6-schema-artifacts",
      "8-compile",
      "9-strip",
      "10-sign",
      "11-notarize",
      "12-manifest",
      "13-provenance-sbom",
      "14-publish",
    ]);
    expect(RELEASE_STAGES.filter((stage) => stage.forLibrary).map((stage) => stage.id)).toEqual([
      "1-codegen",
      "2-container-helper",
      "3-typecheck",
      "4-lint-format",
      "5-test-gates",
      "6-schema-artifacts",
      "7-library-bundle",
      "12-manifest",
      "13-provenance-sbom",
      "14-publish",
    ]);
  });

  test("local rehearsal skips credential-gated work but still writes manifests", async () => {
    const shellStages: Array<{ stageId: string; script: string }> = [];
    const logs: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "all",
      env: localRehearsalEnv,
      runner: {
        spawn: async () => {},
        shell: async ({ stageId, script }) => {
          shellStages.push({ stageId, script });
        },
      },
      logger: (line) => logs.push(line),
    });

    expect(logs).toContain(
      "[release] skip 10-sign (selected release platforms are signed at the manifest layer)",
    );
    expect(logs).toContain("[release] skip 11-notarize (no macOS release platform selected)");
    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 12-manifest signing (checksum manifest signing credentials absent)",
    );
    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 13-provenance-sbom (provenance and cosign credentials absent)",
    );
    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 14-publish (publish credentials absent)",
    );

    const manifestScripts = shellStages
      .filter(({ stageId }) => stageId === "12-manifest")
      .map(({ script }) => script);
    expect(manifestScripts.some((script) => script.includes("dist/SHA256SUMS"))).toBe(true);
    expect(manifestScripts.some((script) => script.includes("dist/SHA512SUMS"))).toBe(true);
    expect(manifestScripts.some((script) => script.includes("dist/update-manifest.json"))).toBe(true);
    expect(manifestScripts.some((script) => script.includes("build-update-manifest.ts"))).toBe(true);
    expect(manifestScripts.some((script) => script.includes("'--version'"))).toBe(true);
    expect(manifestScripts.every((script) => !script.includes("'0.0.0'"))).toBe(true);
    expect(
      shellStages.some(({ stageId, script }) => stageId === "12-manifest" && script.includes("gpg")),
    ).toBe(false);
    expect(shellStages.some(({ stageId }) => stageId === "13-provenance-sbom")).toBe(false);
    expect(shellStages.some(({ stageId }) => stageId === "14-publish")).toBe(false);
  });

  test("non-local release fails closed for missing platform signing credentials", async () => {
    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "10-sign",
        hostPlatform: "win32",
        env: {
          LANDO_RELEASE_SIGNING_IDENTITY: "Developer ID Application: Example",
          LANDO_RELEASE_COSIGN_KEY: "key",
        },
        runner: {
          spawn: async () => {},
          shell: async () => {},
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "10-sign",
      artifactFamily: "binary",
    });
  });

  test("per-platform signing does not require unrelated platform credentials", async () => {
    const macosCommands: Array<ReadonlyArray<string>> = [];
    const windowsCommands: Array<ReadonlyArray<string>> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "10-sign",
      env: { ...macosSigningEnv, LANDO_RELEASE_PLATFORM: "darwin-x64" },
      runner: {
        spawn: async ({ stageId, cmd }) => {
          if (stageId === "10-sign") macosCommands.push(cmd);
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "10-sign",
      env: { ...windowsSigningEnv, LANDO_RELEASE_PLATFORM: "windows-x64" },
      hostPlatform: "win32",
      runner: {
        spawn: async ({ stageId, cmd }) => {
          if (stageId === "10-sign") windowsCommands.push(cmd);
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    expect(macosCommands.map((cmd) => cmd[0])).toEqual(["codesign"]);
    expect(windowsCommands.map((cmd) => cmd[0])).toEqual(["signtool", "cosign", "signtool", "cosign"]);
  });

  test("constructs macOS Developer ID signing commands for both Darwin binaries", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "10-sign",
      env: { ...macosSigningEnv, ...windowsSigningEnv },
      hostPlatform: "win32",
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    expect(spawnStages.filter(({ stageId, cmd }) => stageId === "10-sign" && cmd[0] === "codesign")).toEqual([
      {
        stageId: "10-sign",
        cmd: [
          "codesign",
          "--sign",
          "Developer ID Application: Example",
          "--options",
          "runtime",
          "--timestamp",
          "--entitlements",
          "scripts/lando.entitlements",
          "./dist/lando-darwin-x64",
        ],
      },
      {
        stageId: "10-sign",
        cmd: [
          "codesign",
          "--sign",
          "Developer ID Application: Example",
          "--options",
          "runtime",
          "--timestamp",
          "--entitlements",
          "scripts/lando.entitlements",
          "./dist/lando-darwin-arm64",
        ],
      },
    ]);
  });

  test("submits, staples, and verifies signed macOS artifacts", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "11-notarize",
      env: { ...macosSigningEnv, ...windowsSigningEnv },
      hostPlatform: "win32",
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    expect(spawnStages.filter(({ stageId }) => stageId === "11-notarize")).toEqual([
      {
        stageId: "11-notarize",
        cmd: [
          "xcrun",
          "notarytool",
          "submit",
          "./dist/lando-darwin-x64",
          "--keychain-profile",
          "lando-release",
          "--wait",
        ],
      },
      { stageId: "11-notarize", cmd: ["xcrun", "stapler", "staple", "./dist/lando-darwin-x64"] },
      { stageId: "11-notarize", cmd: ["xcrun", "stapler", "validate", "./dist/lando-darwin-x64"] },
      {
        stageId: "11-notarize",
        cmd: [
          "xcrun",
          "notarytool",
          "submit",
          "./dist/lando-darwin-arm64",
          "--keychain-profile",
          "lando-release",
          "--wait",
        ],
      },
      { stageId: "11-notarize", cmd: ["xcrun", "stapler", "staple", "./dist/lando-darwin-arm64"] },
      { stageId: "11-notarize", cmd: ["xcrun", "stapler", "validate", "./dist/lando-darwin-arm64"] },
    ]);
  });

  test("local rehearsal warning-skips Apple notarization credentials without a keychain profile", async () => {
    const logs: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "11-notarize",
      env: {
        LOCAL_REHEARSAL: "1",
        LANDO_RELEASE_PLATFORM: "darwin-x64",
        LANDO_RELEASE_SIGNING_IDENTITY: "Developer ID Application: Example",
        LANDO_RELEASE_APPLE_ID: "maintainer@example.com",
        LANDO_RELEASE_APPLE_PASSWORD: "app-specific-password",
        LANDO_RELEASE_APPLE_TEAM_ID: "TEAMID123",
      },
      runner: {
        spawn: async () => {},
        shell: async () => {},
      },
      logger: (line) => logs.push(line),
      now: () => 0,
    });

    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 11-notarize (Apple notarization credentials absent)",
    );
  });

  test("rejects password-shaped Apple notarization credentials before secrets enter argv", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];

    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "11-notarize",
        hostPlatform: "win32",
        env: {
          ...windowsSigningEnv,
          LANDO_RELEASE_SIGNING_IDENTITY: "Developer ID Application: Example",
          LANDO_RELEASE_APPLE_ID: "maintainer@example.com",
          LANDO_RELEASE_APPLE_PASSWORD: "app-specific-password",
          LANDO_RELEASE_APPLE_TEAM_ID: "TEAMID123",
        },
        runner: {
          spawn: async ({ stageId, cmd }) => {
            spawnStages.push({ stageId, cmd });
          },
          shell: async () => {},
        },
        logger: () => {},
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "11-notarize",
      artifactFamily: "binary",
    });

    expect(spawnStages.some(({ cmd }) => cmd.includes("app-specific-password"))).toBe(false);
  });

  test("wraps macOS signing command failures in tagged release errors", async () => {
    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "10-sign",
        env: { ...macosSigningEnv, ...windowsSigningEnv },
        hostPlatform: "win32",
        runner: {
          spawn: async ({ stageId, cmd }) => {
            if (stageId === "10-sign" && cmd[0] === "codesign") throw new Error("codesign failed");
          },
          shell: async () => {},
        },
        logger: () => {},
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "10-sign",
      artifactFamily: "binary",
    });
  });

  test("non-local release fails closed when provenance credentials are missing", async () => {
    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "library",
        throughStage: "13-provenance-sbom",
        env: manifestGpgOnlyEnv,
        runner: {
          spawn: async () => {},
          shell: async () => {},
        },
        logger: () => {},
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "13-provenance-sbom",
      artifactFamily: "library",
    });
  });

  test("manifest signing cosign requires complete GitHub OIDC credentials", async () => {
    for (const env of [
      { ...manifestGpgOnlyEnv, LANDO_RELEASE_PLATFORM: "linux-x64", GITHUB_TOKEN: "token" },
      {
        ...manifestGpgOnlyEnv,
        LANDO_RELEASE_PLATFORM: "linux-x64",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
      },
    ]) {
      await expect(
        runRelease({
          deprecationGate: passingDeprecationGate,
          manifestGate: passingManifestGate,
          target: "binary",
          throughStage: "13-provenance-sbom",
          env,
          runner: {
            spawn: async () => {},
            shell: async () => {},
          },
          logger: () => {},
        }),
      ).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "12-manifest",
        artifactFamily: "binary",
      });
    }
  });

  describe("Linux checksum manifest signing", () => {
    test("library-only manifests do not require Linux binary artifacts", async () => {
      const shellStages: Array<{ stageId: string; script: string }> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "library",
        throughStage: "12-manifest",
        env: manifestGpgOnlyEnv,
        runner: {
          spawn: async () => {},
          shell: async ({ stageId, script }) => {
            shellStages.push({ stageId, script });
          },
        },
        logger: () => {},
      });

      const manifestScript = shellStages.find(
        ({ stageId, script }) => stageId === "12-manifest" && script.includes("SHA256SUMS"),
      )?.script;
      expect(manifestScript).toContain(": > dist/SHA256SUMS");
      expect(manifestScript).toContain(": > dist/SHA512SUMS");
      expect(manifestScript).not.toContain("lando-linux-");
      expect(manifestScript).not.toContain("build-update-manifest.ts");
      expect(manifestScript).not.toContain("dist/update-manifest.json");

      const signingScript = shellStages.find(
        ({ stageId, script }) => stageId === "12-manifest" && script.includes("gpg --batch"),
      )?.script;
      expect(signingScript).toContain("gpg --batch --yes --armor --detach-sign dist/SHA256SUMS");
      expect(signingScript).not.toContain("build-update-manifest.ts");
      expect(signingScript).not.toContain("dist/update-manifest.json");
      expect(signingScript).not.toContain("'cosign' 'sign-blob'");
    });

    test("writes checksum manifests for every release binary and GPG-signs them in the manifest stage", async () => {
      const shellStages: Array<{ stageId: string; script: string }> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "12-manifest",
        env: { ...macosSigningEnv, ...windowsSigningEnv, ...manifestSigningEnv },
        hostPlatform: "win32",
        runner: {
          spawn: async () => {},
          shell: async ({ stageId, script }) => {
            shellStages.push({ stageId, script });
          },
        },
        logger: () => {},
      });

      const manifestScripts = shellStages.filter(({ stageId }) => stageId === "12-manifest");
      expect(manifestScripts[0]?.script).toContain("./dist/lando-darwin-arm64");
      expect(manifestScripts[0]?.script).toContain("./dist/lando-darwin-x64");
      expect(manifestScripts[0]?.script).toContain("./dist/lando-linux-arm64");
      expect(manifestScripts[0]?.script).toContain("./dist/lando-linux-x64");
      expect(manifestScripts[0]?.script).toContain("./dist/lando-windows-x64.exe");
      expect(manifestScripts[0]?.script).toContain('sha256sum "./dist/lando-darwin-x64"');
      expect(manifestScripts[0]?.script).toContain('sha256sum "./dist/lando-linux-arm64"');
      expect(manifestScripts[0]?.script).toContain('sha512sum "./dist/lando-linux-x64"');
      expect(manifestScripts[0]?.script).toContain('sha512sum "./dist/lando-windows-x64.exe"');
      expect(manifestScripts[0]?.script).toContain("bun");
      expect(manifestScripts[0]?.script).toContain("build-update-manifest.ts");
      expect(manifestScripts[0]?.script).toContain("dist/update-manifest.json");
      expect(manifestScripts[1]?.script).toContain("gpg --batch --yes --armor --detach-sign dist/SHA256SUMS");
      expect(manifestScripts[1]?.script).toContain("build-update-manifest.ts");
      expect(manifestScripts[1]?.script).toContain("dist/update-manifest.json");
      expect(manifestScripts[1]?.script).not.toContain("--allow-missing-binaries");
      expect(manifestScripts[1]?.script).toContain("gpg --batch --yes --armor --detach-sign dist/SHA512SUMS");
      expect(manifestScripts[1]?.script).toContain(
        "gpg --batch --verify dist/SHA256SUMS.asc dist/SHA256SUMS",
      );
      expect(manifestScripts[1]?.script).toContain(
        "gpg --batch --verify dist/SHA512SUMS.asc dist/SHA512SUMS",
      );
      expect(manifestScripts[1]?.script).toContain("'cosign' 'sign-blob'");
      expect(manifestScripts[1]?.script).toContain("'--output-signature' 'dist/update-manifest.json.sig'");
      expect(manifestScripts[1]?.script).toContain("'--output-certificate' 'dist/update-manifest.json.crt'");
      expect(manifestScripts[1]?.script).toContain("'cosign' 'verify-blob'");
      expect(manifestScripts[1]?.script).toContain("'--signature' 'dist/update-manifest.json.sig'");
      expect(manifestScripts[1]?.script).toContain("'--certificate' 'dist/update-manifest.json.crt'");
    });

    test("checksum manifest generation fails when a required Linux binary is missing", async () => {
      const manifestStage = releaseStage("12-manifest");

      await withReleaseFixtureRoot(async (root) => {
        await mkdir(join(root, "dist"), { recursive: true });
        await writeFile(join(root, "dist", "lando-linux-x64"), "linux-x64", "utf8");
        await withFixtureCwd(root, async () => {
          await expect(
            manifestStage.run({
              target: "binary",
              env: {},
              localRehearsal: false,
              runner: {
                spawn: async () => {},
                shell: async ({ script }) => {
                  await Bun.$`sh -euc ${script}`.quiet();
                },
              },
              logger: () => {},
              now: () => 0,
            }),
          ).rejects.toThrow();
        });
      });
    });

    test("signed update manifest refuses placeholder binary entries", async () => {
      const manifestStage = releaseStage("12-manifest");

      await withReleaseFixtureRoot(async (root) => {
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await withFixtureCwd(root, async () => {
          await expect(
            manifestStage.run({
              target: "binary",
              env: { ...manifestSigningEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
              localRehearsal: false,
              runner: {
                spawn: async () => {},
                shell: async ({ script }) => {
                  await Bun.$`sh -euc ${script}`.quiet();
                },
              },
              logger: () => {},
              now: () => 0,
            }),
          ).rejects.toThrow();
        });
      });
    });

    test("cosign-signs and verifies SHA256SUMS in the provenance stage", async () => {
      const events: Array<string> = [];
      const provenanceCommands: Array<ReadonlyArray<string>> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "all",
        throughStage: "13-provenance-sbom",
        hostPlatform: "win32",
        env: {
          ...macosSigningEnv,
          ...windowsSigningEnv,
          ...manifestSigningEnv,
          ...provenanceSigningEnv,
          ...libraryPublishEnv,
        },
        runner: {
          spawn: async ({ stageId, cmd }) => {
            events.push(`${stageId}:${cmd.join(" ")}`);
            if (stageId === "13-provenance-sbom") provenanceCommands.push(cmd);
          },
          shell: async ({ stageId, script }) => {
            events.push(`${stageId}:${script.split("\n")[0]}`);
          },
        },
        logger: () => {},
      });

      const checksumCommands = provenanceCommands.filter((cmd) => cmd.includes("dist/SHA256SUMS"));
      expect(checksumCommands).toEqual([
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/SHA256SUMS.sig",
          "--output-certificate",
          "dist/SHA256SUMS.crt",
          "dist/SHA256SUMS",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/SHA256SUMS.sig",
          "--certificate",
          "dist/SHA256SUMS.crt",
          "dist/SHA256SUMS",
        ],
      ]);
      const verifyIndex = events.findIndex((event) =>
        event.includes("13-provenance-sbom:cosign verify-blob"),
      );
      expect(verifyIndex).toBeGreaterThanOrEqual(0);
    });

    test("local rehearsal warning-skips incomplete provenance credentials", async () => {
      const logs: Array<string> = [];
      const spawnStages: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "13-provenance-sbom",
        env: {
          LOCAL_REHEARSAL: "1",
          LANDO_RELEASE_PLATFORM: "linux-x64",
          ...manifestGpgOnlyEnv,
          GITHUB_TOKEN: "token",
        },
        runner: {
          spawn: async ({ stageId }) => {
            spawnStages.push(stageId);
          },
          shell: async () => {},
        },
        logger: (line) => logs.push(line),
      });

      expect(logs).toContain(
        "[release] warning LOCAL_REHEARSAL=1: skip 12-manifest signing (update manifest cosign credentials absent)",
      );
      expect(logs).toContain(
        "[release] warning LOCAL_REHEARSAL=1: skip 13-provenance-sbom (provenance and cosign credentials absent)",
      );
      expect(spawnStages).not.toContain("13-provenance-sbom");
    });

    test("binary verification signs every release binary and writes release-note commands", async () => {
      const binaryCommands: Array<ReadonlyArray<string>> = [];
      const releaseNoteScripts: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "13-provenance-sbom",
        hostPlatform: "win32",
        env: {
          ...macosSigningEnv,
          ...windowsSigningEnv,
          ...manifestSigningEnv,
          ...provenanceSigningEnv,
          LANDO_RELEASE_VERSION: "4.0.0-beta.1",
        },
        runner: {
          spawn: async ({ stageId, summary, cmd }) => {
            if (stageId === "13-provenance-sbom" && summary === "cosign-sign and verify release binaries") {
              binaryCommands.push(cmd);
            }
          },
          shell: async ({ summary, script }) => {
            if (summary === "write release-note binary verification commands")
              releaseNoteScripts.push(script);
          },
        },
        logger: () => {},
      });

      expect(binaryCommands).toEqual([
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-darwin-arm64.sig",
          "--output-certificate",
          "dist/lando-darwin-arm64.crt",
          "dist/lando-darwin-arm64",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-darwin-arm64.sig",
          "--certificate",
          "dist/lando-darwin-arm64.crt",
          "dist/lando-darwin-arm64",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-darwin-x64.sig",
          "--output-certificate",
          "dist/lando-darwin-x64.crt",
          "dist/lando-darwin-x64",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-darwin-x64.sig",
          "--certificate",
          "dist/lando-darwin-x64.crt",
          "dist/lando-darwin-x64",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-linux-arm64.sig",
          "--output-certificate",
          "dist/lando-linux-arm64.crt",
          "dist/lando-linux-arm64",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-linux-arm64.sig",
          "--certificate",
          "dist/lando-linux-arm64.crt",
          "dist/lando-linux-arm64",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-linux-x64.sig",
          "--output-certificate",
          "dist/lando-linux-x64.crt",
          "dist/lando-linux-x64",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-linux-x64.sig",
          "--certificate",
          "dist/lando-linux-x64.crt",
          "dist/lando-linux-x64",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-windows-x64.exe.sig",
          "--output-certificate",
          "dist/lando-windows-x64.exe.crt",
          "dist/lando-windows-x64.exe",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-windows-x64.exe.sig",
          "--certificate",
          "dist/lando-windows-x64.exe.crt",
          "dist/lando-windows-x64.exe",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-windows-arm64.exe.sig",
          "--output-certificate",
          "dist/lando-windows-arm64.exe.crt",
          "dist/lando-windows-arm64.exe",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-windows-arm64.exe.sig",
          "--certificate",
          "dist/lando-windows-arm64.exe.crt",
          "dist/lando-windows-arm64.exe",
        ],
      ]);
      expect(releaseNoteScripts).toHaveLength(1);
      const notes = releaseNoteScripts[0] ?? "";
      expect(notes).toContain("Signature: `dist/lando-linux-x64.sig`");
      expect(notes).toContain("Certificate: `dist/lando-linux-x64.crt`");
      expect(notes).toContain("cosign verify-blob \\");
      expect(notes).toContain("--signature dist/lando-linux-x64.sig \\");
      expect(notes).toContain("dist/lando-linux-x64");
    });

    test("binary verification uses the configured identity in CI and release notes", async () => {
      const binaryCommands: Array<ReadonlyArray<string>> = [];
      const releaseNoteScripts: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "13-provenance-sbom",
        env: {
          ...manifestSigningEnv,
          ...provenanceSigningEnv,
          LANDO_RELEASE_PLATFORM: "linux-x64",
          LANDO_RELEASE_COSIGN_CERTIFICATE_IDENTITY_REGEXP: "^https://github.com/example/repo/.+$",
        },
        runner: {
          spawn: async ({ stageId, summary, cmd }) => {
            if (stageId === "13-provenance-sbom" && summary === "cosign-sign and verify release binaries") {
              binaryCommands.push(cmd);
            }
          },
          shell: async ({ summary, script }) => {
            if (summary === "write release-note binary verification commands")
              releaseNoteScripts.push(script);
          },
        },
        logger: () => {},
      });

      expect(binaryCommands[1]).toContain("^https://github.com/example/repo/.+$");
      expect(releaseNoteScripts[0]).toContain(
        '--certificate-identity-regexp "^https://github.com/example/repo/.+$" \\',
      );
    });

    test("binary verification fails closed when a binary signature is missing", async () => {
      let binaryVerifyAttempted = false;

      await expect(
        runRelease({
          deprecationGate: passingDeprecationGate,
          manifestGate: passingManifestGate,
          target: "binary",
          throughStage: "13-provenance-sbom",
          env: {
            ...manifestSigningEnv,
            ...provenanceSigningEnv,
            LANDO_RELEASE_PLATFORM: "linux-x64",
          },
          runner: {
            spawn: async ({ stageId, summary, cmd }) => {
              if (
                stageId === "13-provenance-sbom" &&
                summary === "cosign-sign and verify release binaries" &&
                cmd[1] === "verify-blob" &&
                cmd.at(-1) === "dist/lando-linux-x64"
              ) {
                binaryVerifyAttempted = true;
                throw new Error("missing signature");
              }
            },
            shell: async () => {},
          },
          logger: () => {},
        }),
      ).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "13-provenance-sbom",
        artifactFamily: "binary",
        commandSummary: "generate provenance and SBOM artifacts",
      });
      expect(binaryVerifyAttempted).toBe(true);
    });

    test("binary verification fails closed on a certificate identity / issuer mismatch", async () => {
      let mismatchedVerifyCommand: ReadonlyArray<string> | undefined;

      await expect(
        runRelease({
          deprecationGate: passingDeprecationGate,
          manifestGate: passingManifestGate,
          target: "binary",
          throughStage: "13-provenance-sbom",
          env: {
            ...manifestSigningEnv,
            ...provenanceSigningEnv,
            LANDO_RELEASE_PLATFORM: "linux-x64",
          },
          runner: {
            spawn: async ({ stageId, summary, cmd }) => {
              if (
                stageId === "13-provenance-sbom" &&
                summary === "cosign-sign and verify release binaries" &&
                cmd[1] === "verify-blob" &&
                cmd.at(-1) === "dist/lando-linux-x64"
              ) {
                mismatchedVerifyCommand = cmd;
                throw new Error(
                  "no matching signatures: certificate identity does not match the configured identity regexp",
                );
              }
            },
            shell: async () => {},
          },
          logger: () => {},
        }),
      ).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "13-provenance-sbom",
        artifactFamily: "binary",
        commandSummary: "generate provenance and SBOM artifacts",
      });
      expect(mismatchedVerifyCommand).toContain("--certificate-identity-regexp");
      expect(mismatchedVerifyCommand).toContain(
        "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
      );
      expect(mismatchedVerifyCommand).toContain("--certificate-oidc-issuer");
      expect(mismatchedVerifyCommand).toContain("https://token.actions.githubusercontent.com");
    });

    test("installer script verification signs installer scripts and writes release-note commands", async () => {
      const installerCommands: Array<ReadonlyArray<string>> = [];
      const releaseNoteScripts: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "13-provenance-sbom",
        env: {
          ...manifestSigningEnv,
          ...provenanceSigningEnv,
          LANDO_RELEASE_PLATFORM: "linux-x64",
        },
        runner: {
          spawn: async ({ stageId, summary, cmd }) => {
            if (stageId === "13-provenance-sbom" && summary === "cosign-sign and verify installer scripts") {
              installerCommands.push(cmd);
            }
          },
          shell: async ({ summary, script }) => {
            if (summary === "write release-note binary verification commands")
              releaseNoteScripts.push(script);
          },
        },
        logger: () => {},
      });

      expect(installerCommands).toEqual([
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/install.sh.sig",
          "--output-certificate",
          "dist/install.sh.crt",
          "dist/install.sh",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/install.sh.sig",
          "--certificate",
          "dist/install.sh.crt",
          "dist/install.sh",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/install.ps1.sig",
          "--output-certificate",
          "dist/install.ps1.crt",
          "dist/install.ps1",
        ],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/install.ps1.sig",
          "--certificate",
          "dist/install.ps1.crt",
          "dist/install.ps1",
        ],
      ]);
      const notes = releaseNoteScripts[0] ?? "";
      expect(notes).toContain("## Installer Script Verification");
      expect(notes).toContain("Stable URL: `https://get.lando.dev/install.sh`");
      expect(notes).toContain("Signature: `https://get.lando.dev/install.sh.sig`");
      expect(notes).toContain("Certificate: `https://get.lando.dev/install.sh.crt`");
      expect(notes).toContain('curl -fsSLO "https://get.lando.dev/install.ps1"');
      expect(notes).toContain('curl -fsSLO "https://get.lando.dev/install.ps1.sig"');
      expect(notes).toContain("--signature install.ps1.sig \\");
      expect(notes).toContain("  install.ps1");
    });

    test("installer script verification fails closed when an installer signature is missing", async () => {
      let installerVerifyAttempted = false;

      await expect(
        runRelease({
          deprecationGate: passingDeprecationGate,
          manifestGate: passingManifestGate,
          target: "binary",
          throughStage: "13-provenance-sbom",
          env: {
            ...manifestSigningEnv,
            ...provenanceSigningEnv,
            LANDO_RELEASE_PLATFORM: "linux-x64",
          },
          runner: {
            spawn: async ({ stageId, summary, cmd }) => {
              if (
                stageId === "13-provenance-sbom" &&
                summary === "cosign-sign and verify installer scripts" &&
                cmd[1] === "verify-blob" &&
                cmd.at(-1) === "dist/install.sh"
              ) {
                installerVerifyAttempted = true;
                throw new Error("missing installer signature");
              }
            },
            shell: async () => {},
          },
          logger: () => {},
        }),
      ).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "13-provenance-sbom",
        artifactFamily: "binary",
        commandSummary: "generate provenance and SBOM artifacts",
      });
      expect(installerVerifyAttempted).toBe(true);
    });

    test("installer artifact staging fails closed when a trust root is missing", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");

      await withReleaseFixtureRoot(async (root) => {
        await writeFixtureFile(root, "scripts/install.sh", "#!/bin/sh\n");
        await writeFixtureFile(root, "scripts/install.ps1", "Write-Output 'install'\n");
        await writeFixtureFile(root, "scripts/install/trust/lando-release-gpg.asc", "fixture gpg root\n");
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(root, "dist/release-artifacts.json", '{"schemaVersion":1,"artifacts":{}}');

        await withFixtureCwd(root, async () => {
          await expect(
            provenanceStage.run({
              target: "binary",
              env: { ...provenanceSigningEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
              localRehearsal: false,
              runner: {
                spawn: async () => {},
                shell: async ({ script }) => {
                  const proc = Bun.spawn(["sh", "-euc", script], { stderr: "pipe", stdout: "pipe" });
                  const stderr = await new Response(proc.stderr).text();
                  const exitCode = await proc.exited;
                  if (exitCode !== 0) throw new Error(stderr);
                },
              },
              logger: () => {},
              now: () => 0,
            }),
          ).rejects.toThrow();
        });
      });
    });

    test("installer artifacts are included in the release artifact manifest", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");

      await withReleaseFixtureRoot(async (root) => {
        await writeFixtureFile(root, "scripts/install.sh", "#!/bin/sh\n");
        await writeFixtureFile(root, "scripts/install.ps1", "Write-Output 'install'\n");
        await writeFixtureFile(root, "scripts/install/trust/lando-release-gpg.asc", "fixture gpg root\n");
        await writeFixtureFile(
          root,
          "scripts/install/trust/lando-release-cosign.pub",
          "fixture cosign root\n",
        );
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(root, "dist/release-artifacts.json", '{"schemaVersion":1,"artifacts":{}}');

        await withFixtureCwd(root, async () => {
          await provenanceStage.run({
            target: "binary",
            env: {
              ...provenanceSigningEnv,
              LANDO_RELEASE_PLATFORM: "linux-x64",
              LANDO_RELEASE_VERSION: "4.0.0-beta.1",
            },
            localRehearsal: false,
            runner: {
              spawn: async () => {},
              shell: async ({ script }) => {
                await Bun.$`sh -euc ${script}`.quiet();
              },
            },
            logger: () => {},
            now: () => 0,
          });
        });

        const manifest = JSON.parse(await readFile(join(root, "dist", "release-artifacts.json"), "utf8"));
        expect(manifest.artifacts["install.sh"]).toMatchObject({
          kind: "installer",
          path: "dist/install.sh",
        });
        expect(manifest.artifacts["install.ps1"]).toMatchObject({
          kind: "installer",
          path: "dist/install.ps1",
        });
        expect(manifest.artifacts["lando-release-gpg.asc"]).toMatchObject({ kind: "trust-root" });
        expect(manifest.artifacts["lando-release-cosign.pub"]).toMatchObject({ kind: "trust-root" });
        expect(manifest.artifacts["install.sh"].sbom.path).toBe("dist/install.sh-4.0.0-beta.1-sbom.cdx.json");
        expect(manifest.artifacts["install.ps1"].provenance.path).toBe(
          "dist/install.ps1-4.0.0-beta.1-provenance.slsa.json",
        );
      });
    });

    test("generates CycloneDX SBOMs for release artifacts and links them from the manifest", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");

      await withReleaseFixtureRoot(async (root) => {
        await writeInstallerPublishFixtureFiles(root);
        await writeFixtureFile(root, "dist/lando-linux-arm64", "linux-arm64 artifact");
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(root, "dist/lando-library-0.0.0.tgz", "library archive");
        await writeFixtureFile(root, "dist/release-artifacts.json", '{"schemaVersion":1,"artifacts":{}}');

        await withFixtureCwd(root, async () => {
          await provenanceStage.run({
            target: "all",
            env: {
              ...provenanceSigningEnv,
              LANDO_RELEASE_PLATFORM: "linux-x64",
              LANDO_RELEASE_VERSION: "0.0.0",
            },
            localRehearsal: false,
            runner: {
              spawn: async () => {},
              shell: async ({ script }) => {
                await Bun.$`sh -euc ${script}`.quiet();
              },
            },
            logger: () => {},
            now: () => 0,
          });
        });

        const manifest = JSON.parse(await readFile(join(root, "dist", "release-artifacts.json"), "utf8"));
        const linuxEntry = manifest.artifacts["lando-linux-x64"];
        expect(linuxEntry.path).toBe("dist/lando-linux-x64");
        expect(linuxEntry.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(linuxEntry.sbom.path).toBe("dist/lando-linux-x64-0.0.0-sbom.cdx.json");
        expect(linuxEntry.sbom.sha256).toMatch(/^[0-9a-f]{64}$/);

        const sbom = JSON.parse(await readFile(join(root, linuxEntry.sbom.path), "utf8"));
        expect(sbom.bomFormat).toBe("CycloneDX");
        expect(sbom.specVersion).toBe("1.6");
        expect(sbom.metadata.component.name).toBe("lando-linux-x64");
        expect(sbom.metadata.component.version).toBe("0.0.0");
        expect(sbom.metadata.component.hashes[0]).toEqual({ alg: "SHA-256", content: linuxEntry.sha256 });
        expect(sbom.metadata.tools.components[0].name).toBe("@lando/core release-sbom");
        expect(sbom.components.map((component: { name: string }) => component.name)).toContain("@lando/core");
        expect(manifest.artifacts["lando-library-0.0.0.tgz"].sbom.path).toBe(
          "dist/lando-library-0.0.0-sbom.cdx.json",
        );
      });
    });

    test("generates and signs SLSA provenance for release artifacts", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");
      const provenanceCommands: Array<ReadonlyArray<string>> = [];

      await withReleaseFixtureRoot(async (root) => {
        await writeInstallerPublishFixtureFiles(root);
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(root, "dist/lando-library-4.0.0-beta.1.tgz", "library archive");
        await writeFixtureFile(root, "dist/release-artifacts.json", '{"schemaVersion":1,"artifacts":{}}');

        await withFixtureCwd(root, async () => {
          await provenanceStage.run({
            target: "all",
            env: {
              ...provenanceSigningEnv,
              LANDO_RELEASE_PLATFORM: "linux-x64",
              LANDO_RELEASE_VERSION: "4.0.0-beta.1",
            },
            localRehearsal: false,
            runner: {
              spawn: async ({ cmd }) => {
                if (cmd.some((part) => part.includes("provenance"))) provenanceCommands.push(cmd);
              },
              shell: async ({ script }) => {
                await Bun.$`sh -euc ${script}`.quiet();
              },
            },
            logger: () => {},
            now: () => 0,
          });
        });

        const manifest = JSON.parse(await readFile(join(root, "dist", "release-artifacts.json"), "utf8"));
        const binaryEntry = manifest.artifacts["lando-linux-x64"];
        expect(binaryEntry.provenance.path).toBe("dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json");
        expect(binaryEntry.provenance.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(manifest.artifacts["lando-library-4.0.0-beta.1.tgz"].provenance.path).toBe(
          "dist/lando-library-4.0.0-beta.1-provenance.slsa.json",
        );

        const provenance = JSON.parse(await readFile(join(root, binaryEntry.provenance.path), "utf8"));
        expect(provenance._type).toBe("https://in-toto.io/Statement/v1");
        expect(provenance.predicateType).toBe("https://slsa.dev/provenance/v1");
        expect(provenance.subject).toEqual([
          { name: "lando-linux-x64", digest: { sha256: binaryEntry.sha256 } },
        ]);
        expect(provenance.predicate.runDetails.builder.id).toBe(
          "https://github.com/lando/v4-preview/.github/workflows/release.yml@refs/tags/v4.0.0-beta.1",
        );
        expect(provenance.predicate.buildDefinition.resolvedDependencies[0].uri).toBe(
          "git+https://github.com/lando/v4-preview@refs/tags/v4.0.0-beta.1",
        );
        expect(provenance.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit).toBe(
          "0123456789abcdef0123456789abcdef01234567",
        );
        expect(provenance.predicate.buildDefinition.externalParameters.workflowPath).toBe(
          ".github/workflows/release.yml",
        );
        expect(provenance.predicate.buildDefinition.externalParameters.releaseVersion).toBe("4.0.0-beta.1");
        expect(provenance.predicate.buildDefinition.externalParameters.sourceRef).toBe(
          "refs/tags/v4.0.0-beta.1",
        );

        expect(provenanceCommands).toContainEqual([
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json.sig",
          "--output-certificate",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json.crt",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json",
        ]);
        expect(provenanceCommands).toContainEqual([
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json.sig",
          "--certificate",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json.crt",
          "dist/lando-linux-x64-4.0.0-beta.1-provenance.slsa.json",
        ]);
        expect(provenanceCommands).toContainEqual([
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "dist/install.sh-4.0.0-beta.1-provenance.slsa.json.sig",
          "--output-certificate",
          "dist/install.sh-4.0.0-beta.1-provenance.slsa.json.crt",
          "dist/install.sh-4.0.0-beta.1-provenance.slsa.json",
        ]);
        expect(provenanceCommands).toContainEqual([
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "dist/lando-library-4.0.0-beta.1-provenance.slsa.json.sig",
          "--certificate",
          "dist/lando-library-4.0.0-beta.1-provenance.slsa.json.crt",
          "dist/lando-library-4.0.0-beta.1-provenance.slsa.json",
        ]);
      });
    });

    test("provenance stage fails when a manifest artifact lacks a matching SBOM", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");

      await withReleaseFixtureRoot(async (root) => {
        await writeInstallerPublishFixtureFiles(root);
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(
          root,
          "dist/release-artifacts.json",
          JSON.stringify({
            schemaVersion: 1,
            artifacts: {
              "missing-artifact": { kind: "binary", path: "dist/missing-artifact", sha256: "a".repeat(64) },
            },
          }),
        );

        await withFixtureCwd(root, async () => {
          await expect(
            provenanceStage.run({
              target: "binary",
              env: { ...provenanceSigningEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
              localRehearsal: false,
              runner: {
                spawn: async () => {},
                shell: async ({ script }) => {
                  const proc = Bun.spawn(["sh", "-euc", script], { stderr: "pipe", stdout: "pipe" });
                  const stderr = await new Response(proc.stderr).text();
                  const exitCode = await proc.exited;
                  if (exitCode !== 0) throw new Error(stderr);
                },
              },
              logger: () => {},
              now: () => 0,
            }),
          ).rejects.toThrow("lacks a matching SBOM");
        });
      });
    });

    test("SBOM generation can complete manifest entries created before stage 12", async () => {
      await withReleaseFixtureRoot(async (root) => {
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(
          root,
          "dist/release-artifacts.json",
          JSON.stringify({
            schemaVersion: 1,
            artifacts: {
              "lando-linux-x64": { kind: "binary", path: "dist/lando-linux-x64", sha256: "a".repeat(64) },
            },
          }),
        );

        await withFixtureCwd(root, async () => {
          const manifest = await generateReleaseSboms({
            version: "0.0.0",
            manifestPath: "dist/release-artifacts.json",
            artifacts: [{ kind: "binary", path: "dist/lando-linux-x64" }],
          });

          expect(manifest.artifacts["lando-linux-x64"]?.sbom?.path).toBe(
            "dist/lando-linux-x64-0.0.0-sbom.cdx.json",
          );
        });
      });
    });

    test("provenance stage fails when a manifest artifact lacks a matching attestation", async () => {
      const provenanceStage = releaseStage("13-provenance-sbom");
      const sbom = "{}\n";

      await withReleaseFixtureRoot(async (root) => {
        await writeInstallerPublishFixtureFiles(root);
        await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
        await writeFixtureFile(root, "dist/orphan-sbom.cdx.json", sbom);
        await writeFixtureFile(
          root,
          "dist/release-artifacts.json",
          JSON.stringify({
            schemaVersion: 1,
            artifacts: {
              orphan: {
                kind: "binary",
                path: "dist/orphan",
                sha256: "a".repeat(64),
                sbom: { path: "dist/orphan-sbom.cdx.json", sha256: sha256Text(sbom) },
              },
            },
          }),
        );

        await withFixtureCwd(root, async () => {
          await expect(
            provenanceStage.run({
              target: "binary",
              env: { ...provenanceSigningEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
              localRehearsal: false,
              runner: {
                spawn: async () => {},
                shell: async ({ script }) => {
                  const proc = Bun.spawn(["sh", "-euc", script], { stderr: "pipe", stdout: "pipe" });
                  const stderr = await new Response(proc.stderr).text();
                  const exitCode = await proc.exited;
                  if (exitCode !== 0) throw new Error(stderr);
                },
              },
              logger: () => {},
              now: () => 0,
            }),
          ).rejects.toThrow("lacks a matching SLSA provenance attestation");
        });
      });
    });
  });

  describe("Windows release signing", () => {
    test("signs with signtool, cosign-signs the signed bytes, then verifies before manifest generation", async () => {
      const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];
      const logs: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "12-manifest",
        env: { ...windowsSigningEnv, LOCAL_REHEARSAL: "1", LANDO_RELEASE_PLATFORM: "windows-x64" },
        hostPlatform: "win32",
        runner: {
          spawn: async ({ stageId, cmd }) => {
            spawnStages.push({ stageId, cmd });
          },
          shell: async () => {},
        },
        logger: (line) => logs.push(line),
      });

      const signingCommands = spawnStages
        .filter(({ stageId }) => stageId === "10-sign")
        .map(({ cmd }) => cmd);
      expect(signingCommands).toEqual([
        [
          "signtool",
          "sign",
          "/tr",
          "http://timestamp.digicert.com",
          "/td",
          "sha256",
          "/fd",
          "sha256",
          "/f",
          "certs/windows-release.pfx",
          "./dist/lando-windows-x64.exe",
        ],
        [
          "cosign",
          "sign-blob",
          "--yes",
          "--output-signature",
          "./dist/lando-windows-x64.exe.sig",
          "--output-certificate",
          "./dist/lando-windows-x64.exe.crt",
          "./dist/lando-windows-x64.exe",
        ],
        ["signtool", "verify", "/pa", "/v", "./dist/lando-windows-x64.exe"],
        [
          "cosign",
          "verify-blob",
          "--certificate-identity-regexp",
          "^https://github[.]com/lando/v4-preview/[.]github/workflows/release[.]yml@refs/tags/.+$",
          "--certificate-oidc-issuer",
          "https://token.actions.githubusercontent.com",
          "--signature",
          "./dist/lando-windows-x64.exe.sig",
          "--certificate",
          "./dist/lando-windows-x64.exe.crt",
          "./dist/lando-windows-x64.exe",
        ],
      ]);
      expect(spawnStages.findIndex(({ stageId }) => stageId === "10-sign")).toBeLessThan(
        logs.findIndex((line) => line.startsWith("[release] -> 12-manifest")),
      );
    });

    test("Authenticode-signs every selected Windows release binary", async () => {
      const signedBinaries: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "10-sign",
        env: { ...macosSigningEnv, ...windowsSigningEnv },
        hostPlatform: "win32",
        runner: {
          spawn: async ({ stageId, cmd }) => {
            if (stageId === "10-sign" && cmd[0] === "signtool" && cmd[1] === "sign") {
              const binaryPath = cmd.at(-1);
              if (binaryPath !== undefined) signedBinaries.push(binaryPath);
            }
          },
          shell: async () => {},
        },
        logger: () => {},
      });

      expect(signedBinaries).toEqual(["./dist/lando-windows-arm64.exe", "./dist/lando-windows-x64.exe"]);
    });

    test("LANDO_RELEASE_PLATFORM=windows-arm64 Authenticode-signs only the arm64 binary", async () => {
      const signedBinaries: Array<string> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "10-sign",
        env: { ...windowsSigningEnv, LOCAL_REHEARSAL: "1", LANDO_RELEASE_PLATFORM: "windows-arm64" },
        hostPlatform: "win32",
        runner: {
          spawn: async ({ stageId, cmd }) => {
            if (stageId === "10-sign" && cmd[0] === "signtool" && cmd[1] === "sign") {
              const binaryPath = cmd.at(-1);
              if (binaryPath !== undefined) signedBinaries.push(binaryPath);
            }
          },
          shell: async () => {},
        },
        logger: () => {},
      });

      expect(signedBinaries).toEqual(["./dist/lando-windows-arm64.exe"]);
    });

    test("supports configured timestamp URL, certificate password, and certificate identity verification", async () => {
      const signingCommands: Array<ReadonlyArray<string>> = [];

      await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "10-sign",
        hostPlatform: "win32",
        env: {
          ...windowsSigningEnv,
          LOCAL_REHEARSAL: "1",
          LANDO_RELEASE_PLATFORM: "windows-x64",
          LANDO_RELEASE_WINDOWS_CERTIFICATE_PASSWORD: "secret",
          LANDO_RELEASE_WINDOWS_TIMESTAMP_URL: "http://timestamp.example.test",
          LANDO_RELEASE_COSIGN_CERTIFICATE_IDENTITY_REGEXP: "^https://github.com/example/repo/.+$",
        },
        runner: {
          spawn: async ({ stageId, cmd }) => {
            if (stageId === "10-sign") signingCommands.push(cmd);
          },
          shell: async () => {},
        },
        logger: () => {},
      });

      expect(signingCommands[0]).toEqual([
        "signtool",
        "sign",
        "/tr",
        "http://timestamp.example.test",
        "/td",
        "sha256",
        "/fd",
        "sha256",
        "/f",
        "certs/windows-release.pfx",
        "/p",
        "secret",
        "./dist/lando-windows-x64.exe",
      ]);
      expect(signingCommands[3]).toContain("^https://github.com/example/repo/.+$");
    });

    test("maps signtool and cosign failures to the signing stage", async () => {
      await expect(
        runRelease({
          deprecationGate: passingDeprecationGate,
          manifestGate: passingManifestGate,
          target: "binary",
          throughStage: "10-sign",
          env: { ...windowsSigningEnv, LOCAL_REHEARSAL: "1", LANDO_RELEASE_PLATFORM: "windows-x64" },
          hostPlatform: "win32",
          runner: {
            spawn: async ({ stageId, cmd }) => {
              if (stageId === "10-sign" && cmd[0] === "cosign") throw new Error("cosign unavailable");
            },
            shell: async () => {},
          },
          logger: () => {},
        }),
      ).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "10-sign",
        artifactFamily: "binary",
        commandSummary: "sign release binaries",
      });
    });

    test("redacts the certificate password from command failure messages", () => {
      const failureMessage = redactReleaseCommand([
        "signtool",
        "sign",
        "/tr",
        "http://timestamp.digicert.com",
        "/td",
        "sha256",
        "/fd",
        "sha256",
        "/f",
        "certs/windows-release.pfx",
        "/p",
        "super-secret-password",
        "./dist/lando-windows-x64.exe",
      ]);

      expect(failureMessage).not.toContain("super-secret-password");
      expect(failureMessage).toContain("/p ***");
      expect(failureMessage).toContain("certs/windows-release.pfx");
    });
  });

  test("publish and manifest signing require complete credentials", async () => {
    const shellStages: Array<{ stageId: string; script: string }> = [];
    const logs: Array<string> = [];

    await expect(
      runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "library",
        throughStage: "14-publish",
        env: { GITHUB_TOKEN: "token" },
        runner: {
          spawn: async () => {},
          shell: async ({ stageId, script }) => {
            shellStages.push({ stageId, script });
          },
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "12-manifest",
    });
    expect(
      shellStages.some(({ stageId, script }) => stageId === "12-manifest" && script.includes("gpg")),
    ).toBe(false);

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "library",
      throughStage: "14-publish",
      env: { LOCAL_REHEARSAL: "1", GITHUB_TOKEN: "token" },
      runner: {
        spawn: async () => {},
        shell: async ({ stageId, script }) => {
          shellStages.push({ stageId, script });
        },
      },
      logger: (line) => logs.push(line),
      now: () => 0,
    });
    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 14-publish (publish credentials absent)",
    );

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "library",
      throughStage: "14-publish",
      env: { LOCAL_REHEARSAL: "1", GH_TOKEN: "github-token", ...manifestSigningEnv, ...libraryPublishEnv },
      runner: {
        spawn: async () => {},
        shell: async ({ stageId, script }) => {
          shellStages.push({ stageId, script });
        },
      },
      logger: (line) => logs.push(line),
    });
    expect(logs).toContain(
      "[release] warning LOCAL_REHEARSAL=1: skip 14-publish (local rehearsal never publishes)",
    );
    expect(
      shellStages.some(({ stageId, script }) => stageId === "14-publish" && script.includes("npm publish")),
    ).toBe(false);
  });

  test("credential gates accept manifest alternatives but keep Windows signing scoped", async () => {
    const shellStages: Array<{ stageId: string; script: string }> = [];
    const manifestStage = releaseStage("12-manifest");
    const signingStage = releaseStage("10-sign");

    await expect(
      manifestStage.run({
        target: "all",
        env: {},
        localRehearsal: false,
        runner: {
          spawn: async () => {},
          shell: async ({ stageId, script }) => {
            shellStages.push({ stageId, script });
          },
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toThrow("Missing checksum manifest signing credentials");

    await manifestStage.run({
      target: "all",
      env: {
        GPG_PRIVATE_KEY: "key",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-token",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request",
      },
      localRehearsal: false,
      runner: {
        spawn: async () => {},
        shell: async ({ stageId, script }) => {
          shellStages.push({ stageId, script });
        },
      },
      logger: () => {},
      now: () => 0,
    });

    expect(
      shellStages.some(({ stageId, script }) => stageId === "12-manifest" && script.includes("gpg")),
    ).toBe(true);
    await expect(
      signingStage.run({
        target: "binary",
        env: { LANDO_RELEASE_SIGNING_IDENTITY: "Developer ID Application: Example" },
        localRehearsal: false,
        runner: {
          spawn: async () => {},
          shell: async () => {},
        },
        logger: () => {},
        now: () => 0,
      }),
    ).rejects.toThrow("Missing Windows signing credentials");
  });

  test("binary GitHub Release publishing skips npm package publication", async () => {
    const publishStage = releaseStage("14-publish");
    const shellStages: Array<{
      readonly stageId: string;
      readonly script: string;
      readonly prepareNpmDevPackages?: boolean;
    }> = [];
    const logs: Array<string> = [];

    await withReleaseFixtureRoot(async (root) => {
      const artifactName = "lando-linux-x64";
      const sbomPath = `dist/${artifactName}-4.0.0-beta.1-sbom.cdx.json`;
      const provenancePath = `dist/${artifactName}-4.0.0-beta.1-provenance.slsa.json`;
      for (const path of [
        `dist/${artifactName}`,
        `dist/${artifactName}.sig`,
        `dist/${artifactName}.crt`,
        sbomPath,
        provenancePath,
        `${provenancePath}.sig`,
        `${provenancePath}.crt`,
        "dist/SHA256SUMS",
        "dist/SHA256SUMS.asc",
        "dist/SHA256SUMS.sig",
        "dist/SHA256SUMS.crt",
        "dist/SHA512SUMS",
        "dist/SHA512SUMS.asc",
        "dist/update-manifest.json",
        "dist/update-manifest.json.sig",
        "dist/update-manifest.json.crt",
        "dist/release-notes.md",
      ]) {
        await writeFixtureFile(root, path, path);
      }
      await writeFixtureFile(
        root,
        "dist/release-artifacts.json",
        `${JSON.stringify(
          {
            schemaVersion: 1,
            artifacts: {
              [artifactName]: {
                kind: "binary",
                path: `dist/${artifactName}`,
                sha256: sha256Text(`dist/${artifactName}`),
                sbom: { path: sbomPath, sha256: sha256Text(sbomPath) },
                provenance: { path: provenancePath, sha256: sha256Text(provenancePath) },
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      await withFixtureCwd(root, async () => {
        await publishStage.run({
          target: "binary",
          env: {
            GH_TOKEN: "github-token",
            LANDO_RELEASE_PLATFORM: "linux-x64",
            LANDO_RELEASE_VERSION: "4.0.0-beta.1",
          },
          localRehearsal: false,
          runner: {
            spawn: async () => {},
            shell: async ({ stageId, script, prepareNpmDevPackages }) => {
              shellStages.push({
                stageId,
                script,
                ...(prepareNpmDevPackages === undefined ? {} : { prepareNpmDevPackages }),
              });
            },
          },
          logger: (line) => logs.push(line),
          now: () => 0,
        });
      });
    });

    expect(
      shellStages.some(
        ({ stageId, script }) => stageId === "14-publish" && script.includes("'gh' 'release' 'create'"),
      ),
    ).toBe(true);
    expect(
      shellStages.some(({ stageId, script }) => stageId === "14-publish" && script.includes("npm publish")),
    ).toBe(false);
    expect(shellStages.some(({ prepareNpmDevPackages }) => prepareNpmDevPackages === true)).toBe(false);
    expect(logs).toContain("[release] skip 14-publish npm packages (binary release target)");
  });

  test("publishes the complete GitHub Releases asset set from the release manifest", async () => {
    const publishStage = releaseStage("14-publish");
    const shellStages: Array<{
      readonly stageId: string;
      readonly script: string;
      readonly prepareNpmDevPackages?: boolean;
    }> = [];

    await withReleaseFixtureRoot(async (root) => {
      const artifactEntries: Record<string, unknown> = {};
      const writeArtifactEntry = async (
        name: string,
        kind: "binary" | "library" | "installer" | "trust-root",
      ): Promise<void> => {
        const path = `dist/${name}`;
        const stem = name.endsWith(".exe")
          ? name.slice(0, -".exe".length)
          : name.endsWith(".tgz")
            ? name.slice(0, -".tgz".length)
            : name;
        const versionedStem = stem.endsWith("-4.0.0-beta.1") ? stem : `${stem}-4.0.0-beta.1`;
        const sbomPath = `dist/${versionedStem}-sbom.cdx.json`;
        const provenancePath = `dist/${versionedStem}-provenance.slsa.json`;
        await writeFixtureFile(root, path, `${name} artifact`);
        await writeFixtureFile(root, sbomPath, `${name} sbom`);
        await writeFixtureFile(root, provenancePath, `${name} provenance`);
        await writeFixtureFile(root, `${provenancePath}.sig`, `${name} provenance signature`);
        await writeFixtureFile(root, `${provenancePath}.crt`, `${name} provenance certificate`);
        if (kind === "binary") {
          await writeFixtureFile(root, `${path}.sig`, `${name} signature`);
          await writeFixtureFile(root, `${path}.crt`, `${name} certificate`);
        }
        artifactEntries[name] = {
          kind,
          path,
          sha256: sha256Text(`${name} artifact`),
          sbom: { path: sbomPath, sha256: sha256Text(`${name} sbom`) },
          provenance: { path: provenancePath, sha256: sha256Text(`${name} provenance`) },
        };
      };

      for (const platform of CI_PLATFORMS) {
        await writeArtifactEntry(
          `lando-${platform.id}${platform.id.startsWith("windows-") ? ".exe" : ""}`,
          "binary",
        );
      }
      await writeArtifactEntry("lando-library-4.0.0-beta.1.tgz", "library");
      await writeArtifactEntry("install.sh", "installer");
      await writeArtifactEntry("install.ps1", "installer");
      await writeArtifactEntry("lando-release-gpg.asc", "trust-root");
      await writeArtifactEntry("lando-release-cosign.pub", "trust-root");
      for (const path of [
        "dist/SHA256SUMS",
        "dist/SHA256SUMS.asc",
        "dist/SHA256SUMS.sig",
        "dist/SHA256SUMS.crt",
        "dist/SHA512SUMS",
        "dist/SHA512SUMS.asc",
        "dist/update-manifest.json",
        "dist/update-manifest.json.sig",
        "dist/update-manifest.json.crt",
        "dist/release-notes.md",
      ]) {
        await writeFixtureFile(root, path, path);
      }
      await writeFixtureFile(
        root,
        "dist/release-artifacts.json",
        `${JSON.stringify({ schemaVersion: 1, artifacts: artifactEntries }, null, 2)}\n`,
      );

      await withFixtureCwd(root, async () => {
        await publishStage.run({
          target: "all",
          env: {
            ...libraryPublishEnv,
            GH_TOKEN: "github-token",
            GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
            LANDO_RELEASE_VERSION: "4.0.0-beta.1",
          },
          localRehearsal: false,
          runner: {
            spawn: async () => {},
            shell: async ({ stageId, script, prepareNpmDevPackages }) => {
              shellStages.push({
                stageId,
                script,
                ...(prepareNpmDevPackages === undefined ? {} : { prepareNpmDevPackages }),
              });
            },
          },
          logger: () => {},
          now: () => 0,
        });
      });
    });

    const githubScript = shellStages.find(
      ({ stageId, script }) => stageId === "14-publish" && script.includes("'gh' 'release' 'create'"),
    )?.script;
    expect(githubScript).toContain("'gh' 'release' 'create' 'v4.0.0-beta.1'");
    expect(githubScript).toContain("'--target' '0123456789abcdef0123456789abcdef01234567'");
    expect(githubScript).toContain("'--notes-file' 'dist/release-notes.md'");
    for (const platform of CI_PLATFORMS) {
      const binaryName = `lando-${platform.id}${platform.id.startsWith("windows-") ? ".exe" : ""}`;
      const binaryStem = binaryName.endsWith(".exe") ? binaryName.slice(0, -".exe".length) : binaryName;
      expect(githubScript).toContain(`'dist/${binaryName}'`);
      expect(githubScript).toContain(`'dist/${binaryName}.sig'`);
      expect(githubScript).toContain(`'dist/${binaryName}.crt'`);
      expect(githubScript).toContain(`'dist/${binaryStem}-4.0.0-beta.1-sbom.cdx.json'`);
      expect(githubScript).toContain(`'dist/${binaryStem}-4.0.0-beta.1-provenance.slsa.json'`);
      expect(githubScript).toContain(`'dist/${binaryStem}-4.0.0-beta.1-provenance.slsa.json.sig'`);
      expect(githubScript).toContain(`'dist/${binaryStem}-4.0.0-beta.1-provenance.slsa.json.crt'`);
    }
    expect(githubScript).toContain("'dist/lando-library-4.0.0-beta.1.tgz'");
    expect(githubScript).toContain("'dist/lando-library-4.0.0-beta.1-sbom.cdx.json'");
    expect(githubScript).toContain("'dist/lando-library-4.0.0-beta.1-provenance.slsa.json'");
    expect(githubScript).toContain("'dist/SHA256SUMS'");
    expect(githubScript).toContain("'dist/THIRD_PARTY_NOTICES.md'");
    expect(githubScript).toContain("'dist/SHA256SUMS.asc'");
    expect(githubScript).toContain("'dist/SHA256SUMS.sig'");
    expect(githubScript).toContain("'dist/SHA256SUMS.crt'");
    expect(githubScript).toContain("'dist/SHA512SUMS'");
    expect(githubScript).toContain("'dist/SHA512SUMS.asc'");
    expect(githubScript).toContain("'dist/update-manifest.json'");
    expect(githubScript).toContain("'dist/update-manifest.json.sig'");
    expect(githubScript).toContain("'dist/update-manifest.json.crt'");
    expect(githubScript).toContain("'dist/release-artifacts.json'");
    expect(githubScript).toContain("'dist/release-notes.md'");
    expect(
      shellStages.some(({ stageId, script }) => stageId === "14-publish" && script.includes("npm publish")),
    ).toBe(true);
    expect(
      shellStages.some(
        ({ script, prepareNpmDevPackages }) =>
          script.includes("npm publish") && prepareNpmDevPackages === true,
      ),
    ).toBe(true);
  });

  test("GitHub Release publication fails when a required manifest family is missing", async () => {
    const publishStage = releaseStage("14-publish");

    await withReleaseFixtureRoot(async (root) => {
      await writeFixtureFile(root, "dist/lando-linux-x64", "linux-x64 artifact");
      await writeFixtureFile(
        root,
        "dist/release-artifacts.json",
        `${JSON.stringify(
          {
            schemaVersion: 1,
            artifacts: {
              "lando-linux-x64": {
                kind: "binary",
                path: "dist/lando-linux-x64",
                sha256: sha256Text("linux-x64 artifact"),
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      await withFixtureCwd(root, async () => {
        await expect(
          publishStage.run({
            target: "binary",
            env: {
              GH_TOKEN: "github-token",
              LANDO_RELEASE_PLATFORM: "linux-x64",
              LANDO_RELEASE_VERSION: "4.0.0-beta.1",
            },
            localRehearsal: false,
            runner: {
              spawn: async () => {},
              shell: async () => {},
            },
            logger: () => {},
            now: () => 0,
          }),
        ).rejects.toThrow("Release manifest artifact lando-linux-x64 lacks a matching SBOM");
      });
    });
  });

  test.each([
    { env: {}, refusedPlatforms: "windows-x64, windows-arm64" },
    { env: { LANDO_RELEASE_PLATFORM: "windows-x64" }, refusedPlatforms: "windows-x64" },
  ])(
    "refuses $refusedPlatforms on a Linux host before any compile-stage spawn",
    async ({ env, refusedPlatforms }) => {
      // Given: a Linux release host and a runner that records every spawned command.
      const spawnStages: Array<string> = [];

      // When: the orchestrator reaches Windows compilation.
      const failure = await runRelease({
        deprecationGate: passingDeprecationGate,
        manifestGate: passingManifestGate,
        target: "binary",
        throughStage: "8-compile",
        env,
        hostPlatform: "linux",
        runner: {
          spawn: async ({ stageId }) => {
            spawnStages.push(stageId);
          },
          shell: async () => {},
        },
        logger: () => {},
        now: () => 0,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      // Then: the specific remediation survives stage wrapping, with no install or build.
      expect(failure).toBeInstanceOf(ReleaseStageError);
      expect(failure).toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "8-compile",
        artifactFamily: "binary",
        commandSummary: `compile ${refusedPlatforms} on a linux host`,
        remediation:
          "Bun embeds the Lando icon and Windows version info only when compiling on Windows. Run the Windows compile on a Windows host with LANDO_RELEASE_PLATFORM=windows-x64 (or windows-arm64), and the other targets with LANDO_RELEASE_PLATFORM on their hosts.",
      });
      if (!(failure instanceof ReleaseStageError)) throw new Error("Expected a release stage error");
      expect(failure.cause).not.toBeInstanceOf(ReleaseStageError);
      expect(spawnStages).not.toContain("8-compile");
    },
  );

  test("direct compile stage defaults to process.platform when hostPlatform is omitted", async () => {
    // Given: a Windows target without an injected host platform.
    const commands: Array<ReadonlyArray<string>> = [];

    // When: the stage runs directly, bypassing the orchestrator's default.
    const compilation = releaseStage("8-compile").run({
      target: "binary",
      env: { LANDO_RELEASE_PLATFORM: "windows-x64" },
      localRehearsal: false,
      runner: {
        spawn: async ({ cmd }) => {
          commands.push(cmd);
        },
        shell: async () => {},
      },
      logger: () => {},
      now: () => 0,
    });

    // Then: the actual host determines whether compilation can start.
    if (process.platform === "win32") {
      await expect(compilation).resolves.toBeUndefined();
      expect(commands[1]).toContain("bun-windows-x64");
    } else {
      await expect(compilation).rejects.toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "8-compile",
        commandSummary: `compile windows-x64 on a ${process.platform} host`,
      });
      expect(commands).toEqual([]);
    }
  });

  test("compile stage builds a selected Linux binary on a Linux host", async () => {
    // Given: a Linux-only release selection on a Linux host.
    const commands: Array<ReadonlyArray<string>> = [];

    // When: the compile stage runs.
    await releaseStage("8-compile").run({
      target: "binary",
      env: { LANDO_RELEASE_PLATFORM: "linux-x64" },
      hostPlatform: "linux",
      localRehearsal: false,
      runner: {
        spawn: async ({ cmd }) => {
          commands.push(cmd);
        },
        shell: async () => {},
      },
      logger: () => {},
      now: () => 0,
    });

    // Then: dependency installation, compilation, and sanitization run normally.
    expect(commands).toEqual([
      ["bun", "install", "--frozen-lockfile", "--os=*", "--cpu=*"],
      ["bun", "run", "check:compiled-binary-notices"],
      [
        "bun",
        "run",
        "scripts/build-compiled-binary.ts",
        "--target",
        "bun-linux-x64",
        "--outfile",
        "./dist/lando-linux-x64",
        "--minify",
        "--sourcemap=external",
      ],
      ["bun", "run", "scripts/sanitize-compiled-binary.ts", "./dist/lando-linux-x64"],
    ]);
  });

  test("local rehearsal compiles the Windows release artifact before signing", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];
    const logs: Array<string> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "8-compile",
      env: { ...localRehearsalEnv, LANDO_RELEASE_PLATFORM: "windows-x64" },
      hostPlatform: "win32",
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: (line) => logs.push(line),
    });

    expect([...new Set(spawnStages.map(({ stageId }) => stageId))]).toEqual([
      "1-codegen",
      "2-container-helper",
      "3-typecheck",
      "4-lint-format",
      "5-test-gates",
      "6-schema-artifacts",
      "8-compile",
    ]);
    expect(spawnStages.at(-2)?.cmd).toEqual([
      "bun",
      "run",
      "scripts/build-compiled-binary.ts",
      "--target",
      "bun-windows-x64",
      "--outfile",
      "./dist/lando-windows-x64.exe",
      "--minify",
      "--sourcemap=external",
    ]);
    expect(spawnStages.at(-1)?.cmd).toEqual([
      "bun",
      "run",
      "scripts/sanitize-compiled-binary.ts",
      "./dist/lando-windows-x64.exe",
    ]);
    expect(spawnStages.some(({ cmd }) => cmd.includes("linux-x64"))).toBe(false);
    expect(logs.some((line) => line.includes("10-sign"))).toBe(false);
  });

  test("compile stage builds every CI platform binary with bytecode on a Windows host", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];
    let now = 0;

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "8-compile",
      env: {},
      hostPlatform: "win32",
      now: () => now,
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
          if (stageId === "8-compile" && cmd[2] === "scripts/build-compiled-binary.ts") now += 42_000;
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    const compileCommands = spawnStages.filter(({ stageId }) => stageId === "8-compile");
    expect(compileCommands.map(({ cmd }) => cmd)).toEqual([
      ["bun", "install", "--frozen-lockfile", "--os=*", "--cpu=*"],
      ["bun", "run", "check:compiled-binary-notices"],
      ...CI_PLATFORMS.flatMap((platform) => {
        const outfile = `./dist/lando-${platform.id}${platform.id.startsWith("windows-") ? ".exe" : ""}`;
        return [
          [
            "bun",
            "run",
            "scripts/build-compiled-binary.ts",
            "--target",
            platform.bunTarget,
            "--outfile",
            outfile,
            "--minify",
            "--sourcemap=external",
          ],
          ["bun", "run", "scripts/sanitize-compiled-binary.ts", outfile],
        ];
      }),
    ]);
    expect(CI_PLATFORMS.map((platform) => platform.id)).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
      "windows-x64",
      "windows-arm64",
    ]);
  });

  test("compile stage stamps LANDO_RELEASE_VERSION into the version define", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "8-compile",
      env: {
        ...localRehearsalEnv,
        LANDO_RELEASE_PLATFORM: "linux-x64",
        LANDO_RELEASE_VERSION: "4.1.0-beta.2",
      },
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    const compileCmd = spawnStages.find(
      ({ stageId, cmd }) => stageId === "8-compile" && cmd[2] === "scripts/build-compiled-binary.ts",
    );
    expect(compileCmd?.cmd).toContain("4.1.0-beta.2");
  });

  test("local rehearsal compile without LANDO_RELEASE_VERSION omits placeholder stamp", async () => {
    const spawnStages: Array<{ stageId: string; cmd: ReadonlyArray<string> }> = [];

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "8-compile",
      env: { ...localRehearsalEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
      runner: {
        spawn: async ({ stageId, cmd }) => {
          spawnStages.push({ stageId, cmd });
        },
        shell: async () => {},
      },
      logger: () => {},
    });

    const compileCmd = spawnStages.find(
      ({ stageId, cmd }) => stageId === "8-compile" && cmd[2] === "scripts/build-compiled-binary.ts",
    )?.cmd;
    expect(compileCmd).toBeDefined();
    expect(compileCmd).not.toContain("--version");
    expect(compileCmd).not.toContain("0.0.0");

    const stamp = resolveCompiledBinaryVersion({
      env: {},
      cwd: join(import.meta.dirname, "../../.."),
    });
    expect(isPlaceholderCoreVersion(stamp)).toBe(false);
    expect(stamp).toMatch(/^4\.\d+\.\d+/);
  });

  test("compile stage reports duration and fails the linux-x64 cold-build budget", async () => {
    let now = 0;
    const failure = await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "8-compile",
      env: {},
      hostPlatform: "win32",
      now: () => now,
      runner: {
        spawn: async ({ stageId, cmd }) => {
          if (stageId !== "8-compile" || cmd[2] !== "scripts/build-compiled-binary.ts") return;
          now += cmd.includes("bun-linux-x64") ? 600_001 : 10_000;
        },
        shell: async () => {},
      },
      logger: () => {},
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({
      _tag: "ReleaseStageError",
      stageId: "8-compile",
      artifactFamily: "binary",
      cause: {
        _tag: "ReleaseCompileBudgetError",
        platformId: "linux-x64",
        durationMs: 600_001,
        budgetMs: 600_000,
      },
    });
  });

  test("local rehearsal reports compile duration before later credential skips", async () => {
    const logs: Array<string> = [];
    let now = 0;

    await runRelease({
      deprecationGate: passingDeprecationGate,
      manifestGate: passingManifestGate,
      target: "binary",
      throughStage: "11-notarize",
      env: { ...localRehearsalEnv, LANDO_RELEASE_PLATFORM: "linux-x64" },
      now: () => now,
      runner: {
        spawn: async ({ stageId, cmd }) => {
          if (stageId === "8-compile" && cmd[2] === "scripts/build-compiled-binary.ts") now += 25_000;
        },
        shell: async () => {},
      },
      logger: (line) => logs.push(line),
    });

    const compileDurationIndex = logs.findIndex((line) =>
      line.includes("[release] compile linux-x64 completed in 25000ms (budget 600000ms)"),
    );
    const signingSkipIndex = logs.findIndex((line) => line.includes("skip 10-sign"));
    const notarizeSkipIndex = logs.findIndex((line) => line.includes("skip 11-notarize"));
    expect(compileDurationIndex).toBeGreaterThanOrEqual(0);
    expect(signingSkipIndex).toBeGreaterThan(compileDurationIndex);
    expect(notarizeSkipIndex).toBeGreaterThan(compileDurationIndex);
  });

  describe("deprecation gate", () => {
    test("runs the deprecation gate after codegen and before type-check", async () => {
      const events: Array<string> = [];

      await runRelease({
        target: "all",
        env: localRehearsalEnv,
        deprecationGate: async () => {
          events.push("deprecation-gate");
          return { ok: true, offenders: [] };
        },
        runner: {
          spawn: async ({ stageId }) => {
            events.push(stageId);
          },
          shell: async ({ stageId }) => {
            events.push(stageId);
          },
        },
        logger: () => {},
      });

      const codegenIndex = events.indexOf("1-codegen");
      const gateIndex = events.indexOf("deprecation-gate");
      const helperIndex = events.indexOf("2-container-helper");
      const typecheckIndex = events.indexOf("3-typecheck");
      expect(codegenIndex).toBeGreaterThanOrEqual(0);
      expect(gateIndex).toBe(codegenIndex + 1);
      expect(helperIndex).toBe(gateIndex + 1);
      expect(typecheckIndex).toBe(helperIndex + 1);
    });

    test("blocks the release when a deprecation removeIn has arrived (synthetic fixture)", async () => {
      await withReleaseFixtureRoot(async (root) => {
        await writeFixtureFile(
          root,
          "sdk/src/public.ts",
          `
            import { Effect } from "effect";
            import { markDeprecated } from "@lando/sdk/services";
            const staleNotice = { since: "4.1.0", removeIn: "5.0.0", note: "Use newApi instead." };
            /** @deprecated Deprecated since 4.1.0; remove in 5.0.0. Use newApi instead. */
            export const staleApi = markDeprecated(staleNotice, "staleApi", () => Effect.succeed("ok"));
          `,
        );

        const failure = await runRelease({
          target: "all",
          throughStage: "3-typecheck",
          env: {},
          deprecationGate: ({ env }) =>
            checkDeprecationReleaseGate({
              root,
              targetRelease: "5.0.0",
              releasedOrPending: ["4.1.0", "4.2.0", "5.0.0", "5.1.0"],
              env,
            }),
          runner: {
            spawn: async () => {},
            shell: async () => {},
          },
          logger: () => {},
        }).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(failure).toMatchObject({ _tag: "ReleaseStageError", stageId: "deprecation-gate" });
        const cause = (failure as { cause: Error }).cause;
        expect(cause).toBeInstanceOf(Error);
        const message = cause.message;
        expect(message).toContain("staleApi");
        expect(message).toContain("sdk/src/public.ts");
        expect(message).toContain("removeIn=5.0.0");
        expect(message).toContain("Remove staleApi before releasing 5.0.0");
      });
    });

    test("formats each blocked surface with file, removeIn, and the removal action", async () => {
      const failure = await runRelease({
        target: "all",
        throughStage: "3-typecheck",
        env: {},
        deprecationGate: async () => ({
          ok: false,
          offenders: [
            {
              file: "/tmp/example/sdk/src/public.ts",
              line: 7,
              exportName: "staleApi",
              reason: "DeprecationStaleError: surface is still present at removeIn 5.0.0",
              removeIn: "5.0.0",
              expectedAction: "Remove staleApi before releasing 5.0.0; its removeIn (5.0.0) has arrived.",
            },
          ],
        }),
        runner: {
          spawn: async () => {},
          shell: async () => {},
        },
        logger: () => {},
      }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toMatchObject({
        _tag: "ReleaseStageError",
        stageId: "deprecation-gate",
        artifactFamily: "binary+library",
        commandSummary: "bun run scripts/check-deprecations.ts",
      });
      const message = (failure as { cause: Error }).cause.message;
      expect(message).toContain("staleApi");
      expect(message).toContain("public.ts:7");
      expect(message).toContain("removeIn=5.0.0");
      expect(message).toContain("Remove staleApi before releasing 5.0.0; its removeIn (5.0.0) has arrived.");
    });

    test("runs the same deprecation gate in local rehearsal and CI release mode", async () => {
      const calls: Array<boolean> = [];
      const recordingGate = (localRehearsal: boolean) => async () => {
        calls.push(localRehearsal);
        return { ok: true as const, offenders: [] };
      };

      for (const local of [true, false]) {
        await runRelease({
          target: "all",
          throughStage: "3-typecheck",
          env: local ? { LOCAL_REHEARSAL: "1" } : {},
          deprecationGate: recordingGate(local),
          runner: {
            spawn: async () => {},
            shell: async () => {},
          },
          logger: () => {},
        });
      }

      expect(calls).toEqual([true, false]);
    });
  });
});
