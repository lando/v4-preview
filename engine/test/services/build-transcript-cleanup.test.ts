import { describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ServiceName } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  openArtifactBuildResults,
  recordArtifactBuildResult,
} from "../../src/services/build-artifact-results.ts";
import { warnBuildOutputCleanupFailure } from "../../src/services/build-output-cleanup-warning.ts";
import { BuildOwner } from "../../src/services/build-owner.ts";
import {
  clearAppBuildResults,
  openAppBuildResults,
  recordBuildResult,
} from "../../src/services/build-results.ts";
import {
  removeBuildTranscripts,
  sweepAppBuildTranscripts,
} from "../../src/services/build-transcript-cleanup.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const withRoot = async <T>(run: (root: string) => Promise<T>): Promise<T> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-build-cleanup-")));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("sweepAppBuildTranscripts", () => {
  test("keeps a referenced transcript whose recorded root is spelled differently", async () => {
    await withRoot(async (root) => {
      // Given a transcript on disk and an index entry with the same service dir and file name but
      // a different user data root spelling (a symlinked home, a different env variable spelling).
      const store = makeTestStateStore();
      const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
      const transcript = join(root, "builds", "owners", owner.key, "app", "web", "key.log");
      await mkdir(dirname(transcript), { recursive: true });
      await writeFile(transcript, "output\n");
      const bucket = await Effect.runPromise(openAppBuildResults(store.service, owner));
      await Effect.runPromise(
        recordBuildResult(bucket, {
          buildKey: "key",
          service: ServiceName.make("web"),
          phase: "app",
          step: "web:app:install",
          outcome: "complete",
          exitCode: 0,
          durationMs: 1,
          transcriptPath: AbsolutePath.make(
            join("/symlinked-home/lando", "builds", "owners", owner.key, "app", "web", "key.log"),
          ),
        }),
      );

      // When
      await Effect.runPromise(
        sweepAppBuildTranscripts({
          stateStore: store.service,
          owner,
          phase: "app",
          userDataRoot: root,
          redact: (text) => text,
        }),
      );

      // Then
      expect(await Bun.file(transcript).exists()).toBe(true);
    });
  });

  test("keeps an artifact transcript another owner's reused record still points at", async () => {
    await withRoot(async (root) => {
      // Given owner A's transcripts, where only owner B's record (reused from A) names one of them.
      const store = makeTestStateStore();
      const owner = BuildOwner.root(AbsolutePath.make("/tmp/app-a"));
      const other = BuildOwner.root(AbsolutePath.make("/tmp/app-b"));
      const directory = join(root, "builds", "owners", owner.key, "artifact", "web");
      const reused = join(directory, "shared.log");
      const stale = join(directory, "stale.log");
      await mkdir(directory, { recursive: true });
      await writeFile(reused, "build output\n");
      await writeFile(stale, "old output\n");
      const bucket = await Effect.runPromise(openArtifactBuildResults(store.service));
      await Effect.runPromise(
        recordArtifactBuildResult(bucket, {
          owner: other.key,
          providerId: "podman",
          phase: "artifact",
          service: ServiceName.make("web"),
          buildKey: "shared",
          artifactRef: "lando-build-0000abcd-podman-web-shared",
          artifactOrigin: "build",
          outcome: "complete",
          durationMs: 1,
          transcriptPath: AbsolutePath.make(reused),
        }),
      );

      // When A's artifact phase is swept.
      await Effect.runPromise(
        sweepAppBuildTranscripts({
          stateStore: store.service,
          owner,
          phase: "artifact",
          userDataRoot: root,
          redact: (text) => text,
        }),
      );

      // Then the transcript B's record shows stays, and the unreferenced one goes.
      expect(await Bun.file(reused).exists()).toBe(true);
      expect(await Bun.file(stale).exists()).toBe(false);
    });
  });

  test("sweeps a scratch app phase against the per-app index", async () => {
    await withRoot(async (root) => {
      // Given a scratch app with one referenced app-step transcript and one stale transcript.
      const store = makeTestStateStore();
      const appId = "scratch-demo-123456";
      const owner = BuildOwner.scratch(AppId.make(appId));
      const directory = join(root, "builds", "scratch", appId, "app", "web");
      const referenced = join(directory, "install.log");
      const stale = join(directory, "stale.log");
      await mkdir(directory, { recursive: true });
      await writeFile(referenced, "install output\n");
      await writeFile(stale, "stale output\n");
      const bucket = await Effect.runPromise(openAppBuildResults(store.service, owner));
      await Effect.runPromise(
        recordBuildResult(bucket, {
          buildKey: "install",
          service: ServiceName.make("web"),
          phase: "app",
          step: "web:app:install",
          outcome: "complete",
          exitCode: 0,
          durationMs: 1,
          transcriptPath: AbsolutePath.make(referenced),
        }),
      );

      // When the scratch app phase is swept.
      await Effect.runPromise(
        sweepAppBuildTranscripts({
          stateStore: store.service,
          owner,
          phase: "app",
          userDataRoot: root,
          redact: (text) => text,
        }),
      );

      // Then the shared image index never decides the app phase: the app's own entry is consulted.
      expect(await Bun.file(referenced).exists()).toBe(true);
      expect(await Bun.file(stale).exists()).toBe(false);
    });
  });
});

describe("removeBuildTranscripts", () => {
  test.skipIf(process.platform === "win32")(
    "does not unlink an app entry whose parent symlinks outside the data root",
    async () => {
      await withRoot(async (root) => {
        // Given a `builds` directory that is a symlink to an outside directory holding a file
        // named after the app.
        const userDataRoot = join(root, "data");
        const outside = join(root, "outside");
        await mkdir(userDataRoot);
        await mkdir(outside);
        await mkdir(join(outside, "owners"));
        const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
        const victim = join(outside, "owners", owner.key);
        await writeFile(victim, "keep me\n");
        await symlink(outside, join(userDataRoot, "builds"));

        // When the app's build output is removed.
        await Effect.runPromise(removeBuildTranscripts({ userDataRoot, owner, providerId: "test" }));

        // Then the outside file survives: the unlink branch checks its parent first.
        expect(await readFile(victim, "utf8")).toBe("keep me\n");
      });
    },
  );

  test.skipIf(process.platform === "win32")(
    "unlinks a symlink at the app path without following it",
    async () => {
      await withRoot(async (root) => {
        // Given an app path that is a symlink to a directory outside the data root.
        const userDataRoot = join(root, "data");
        const outside = join(root, "outside");
        await mkdir(join(userDataRoot, "builds", "owners"), { recursive: true });
        await mkdir(outside);
        const insideOutside = join(outside, "transcript.log");
        await writeFile(insideOutside, "outside output\n");
        const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
        const appDir = join(userDataRoot, "builds", "owners", owner.key);
        await symlink(outside, appDir);

        // When the app's build output is removed.
        await Effect.runPromise(removeBuildTranscripts({ userDataRoot, owner, providerId: "test" }));

        // Then the link itself is gone and its target is untouched.
        await expect(lstat(appDir)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(insideOutside, "utf8")).toBe("outside output\n");
      });
    },
  );

  test("two directories that cannot be cleaned on one provider are two warnings", async () => {
    await withRoot(async (root) => {
      const outside = await realpath(await mkdtemp(join(tmpdir(), "lando-build-outside-")));
      try {
        // Given: a builds tree that escapes the user data root, for two owners
        await symlink(outside, join(root, "builds"));
        const first = BuildOwner.root(AbsolutePath.make("/tmp/app-a"));
        const second = BuildOwner.root(AbsolutePath.make("/tmp/app-b"));
        await mkdir(join(outside, "owners", first.key), { recursive: true });
        await mkdir(join(outside, "owners", second.key), { recursive: true });
        const collector = makeCommandWarnings();

        // When: both cleanups fail on the same provider
        await Effect.runPromise(
          Effect.forEach(
            [first, second],
            (owner) => removeBuildTranscripts({ userDataRoot: root, owner, providerId: "test" }),
            { discard: true },
          ).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
        );

        // Then: each directory is its own warning, not one collapsed entry
        const warnings = await Effect.runPromise(collector.list);
        expect(warnings.map((warning) => [warning.code, warning.context])).toEqual([
          [
            "LANDO_BUILD_OUTPUT_CLEANUP_FAILED",
            { provider: "test", path: join(root, "builds", "owners", first.key) },
          ],
          [
            "LANDO_BUILD_OUTPUT_CLEANUP_FAILED",
            { provider: "test", path: join(root, "builds", "owners", second.key) },
          ],
        ]);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });

  test("an index failure identifies the owner and never prescribes deleting a path", async () => {
    // Given: a build-result index that cannot be opened, as a scratch destroy can find
    const collector = makeCommandWarnings();
    const owner = BuildOwner.scratch(AppId.make("scratch-1"));
    const store = makeTestStateStore().service;
    const failing: StateStoreShape = {
      ...store,
      open: () =>
        Effect.fail(
          new StateStoreError({
            reason: "lock",
            operation: "open",
            message: "build results are locked",
            remediation: "Restore access to the build cache and retry.",
          }),
        ),
    };
    // When: the destroy site reports the composite cleanup failure
    const failure = await Effect.runPromise(Effect.flip(clearAppBuildResults(failing, owner)));
    await Effect.runPromise(
      warnBuildOutputCleanupFailure({
        providerId: "test",
        kind: "index",
        owner: String(owner.key),
        phase: "composite",
        message: failure.message,
      }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
    );
    // Then: the warning names the owner, has no path, and offers recovery without a delete
    const [warning] = await Effect.runPromise(collector.list);
    expect(warning?.code).toBe("LANDO_BUILD_OUTPUT_CLEANUP_FAILED");
    expect(warning?.context).toEqual({ provider: "test", owner: String(owner.key), phase: "composite" });
    expect(warning?.context).not.toHaveProperty("path");
    expect(warning?.remediation).toBe("Fix the reported error; the next build or sweep retries cleanup.");
    expect(warning?.remediation).not.toContain("Delete");
  });

  test("a sweep whose index cannot be read reports its owner and deletes nothing", async () => {
    await withRoot(async (root) => {
      // Given: an app transcript on disk and an index that cannot be opened
      const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
      const transcript = join(root, "builds", "owners", owner.key, "app", "web", "key.log");
      await mkdir(dirname(transcript), { recursive: true });
      await writeFile(transcript, "output\n");
      const collector = makeCommandWarnings();
      const failing: StateStoreShape = {
        ...makeTestStateStore().service,
        open: () =>
          Effect.fail(
            new StateStoreError({
              reason: "lock",
              operation: "open",
              message: "build results are locked",
              remediation: "Restore access to the build cache and retry.",
            }),
          ),
      };

      // When: the sweep runs for that app
      await Effect.runPromise(
        sweepAppBuildTranscripts({
          owner,
          phase: "app",
          stateStore: failing,
          userDataRoot: root,
          providerId: "test",
          redact: (text) => text,
        }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
      );

      // Then: the warning names the owner and the sweep never ran on unknown references
      const warnings = await Effect.runPromise(collector.list);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "LANDO_BUILD_OUTPUT_CLEANUP_FAILED",
        remediation: "Fix the reported error; the next build or sweep retries cleanup.",
        context: { provider: "test", owner: owner.key, phase: "app" },
      });
      expect(await readFile(transcript, "utf8")).toBe("output\n");
    });
  });

  test("both index reads failing for one owner are two warnings", async () => {
    await withRoot(async (root) => {
      // Given: one app whose artifact and app record stores both cannot be read
      const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
      const collector = makeCommandWarnings();
      const failing: StateStoreShape = {
        ...makeTestStateStore().service,
        open: () =>
          Effect.fail(
            new StateStoreError({
              reason: "lock",
              operation: "open",
              message: "build results are locked",
              remediation: "Restore access to the build cache and retry.",
            }),
          ),
      };

      // When both phases sweep
      await Effect.runPromise(
        Effect.forEach(
          ["artifact", "app"] as const,
          (phase) =>
            sweepAppBuildTranscripts({
              owner,
              phase,
              stateStore: failing,
              userDataRoot: root,
              providerId: "test",
              redact: (text) => text,
            }),
          { discard: true },
        ).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
      );

      // Then: the store is part of the identity, so neither warning suppresses the other
      const warnings = await Effect.runPromise(collector.list);
      expect(warnings.map((warning) => warning.context)).toEqual([
        { provider: "test", owner: owner.key, phase: "artifact" },
        { provider: "test", owner: owner.key, phase: "app" },
      ]);
    });
  });

  test("a sweep that cannot clean a phase directory names it without advising deletion", async () => {
    await withRoot(async (root) => {
      const outside = await realpath(await mkdtemp(join(tmpdir(), "lando-build-outside-")));
      try {
        // Given: a phase directory that escapes the user data root through a symlinked builds tree
        await symlink(outside, join(root, "builds"));
        const owner = BuildOwner.root(AbsolutePath.make("/tmp/app"));
        await mkdir(join(outside, "owners", owner.key, "app", "web"), { recursive: true });
        const collector = makeCommandWarnings();

        // When
        await Effect.runPromise(
          sweepAppBuildTranscripts({
            owner,
            phase: "app",
            stateStore: makeTestStateStore().service,
            userDataRoot: root,
            providerId: "test",
            redact: (text) => text,
          }).pipe(Effect.provide(Events.layerRuntime), Effect.provideService(CommandWarnings, collector)),
        );

        // Then: the warning names the directory and asks for a retry, not for deleting it
        const [warning] = await Effect.runPromise(collector.list);
        expect(warning).toMatchObject({
          code: "LANDO_BUILD_OUTPUT_CLEANUP_FAILED",
          context: { provider: "test", path: join(root, "builds", "owners", owner.key, "app") },
        });
        expect(warning?.remediation).toBe("Fix the reported error; the next build or sweep retries cleanup.");
        expect(warning?.remediation).not.toContain("Delete");
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });
  });
});
