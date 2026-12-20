import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScenarioContextFactory } from "@lando/core/testing";
import { Cause, Effect, Exit } from "effect";
import {
  ScenarioOwnershipError,
  findScenarioOwnershipMismatches,
} from "../../src/testing/scenario-ownership";
import { withEnvVar } from "../_support/temp-cwd";

const hostUid = process.getuid?.();
const linux = process.platform === "linux" && hostUid !== undefined;

const withFixture = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "lando-ownership-test-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("walks dependency directories and reports relative paths with actual IDs", () =>
  withFixture(async (dir) => {
    const file = join(dir, "node_modules", "example.js");
    await mkdir(join(dir, "node_modules"));
    await writeFile(file, "");
    const { uid, gid } = await lstat(file);

    const offenders = await findScenarioOwnershipMismatches(dir, uid + 1);

    expect(offenders).toContainEqual({ path: join("node_modules", "example.js"), uid, gid });
  }));

test("stops collecting at 20 ownership mismatches", () =>
  withFixture(async (dir) => {
    await Promise.all(Array.from({ length: 25 }, (_, index) => writeFile(join(dir, String(index)), "")));
    const { uid } = await lstat(dir);

    const offenders = await findScenarioOwnershipMismatches(dir, uid + 1);

    expect(offenders).toHaveLength(20);
  }));

test.skipIf(process.platform === "win32")("checks symlinks themselves without traversing their targets", () =>
  withFixture(async (dir) => {
    const workspace = join(dir, "app");
    const target = join(dir, "target");
    await mkdir(workspace);
    await mkdir(target);
    await writeFile(join(target, "outside.txt"), "");
    await symlink(target, join(workspace, "link"));
    const { uid } = await lstat(workspace);

    const offenders = await findScenarioOwnershipMismatches(workspace, uid + 1);

    expect(offenders.map(({ path }) => path)).toEqual([".", "link"]);
  }),
);

test("accepts a clean workspace with nested files", () =>
  withFixture(async (dir) => {
    await mkdir(join(dir, "vendor"));
    await writeFile(join(dir, "vendor", "autoload.php"), "");
    const { uid } = await lstat(dir);

    expect(await findScenarioOwnershipMismatches(dir, uid)).toEqual([]);
  }));

for (const { keep, workspaceRemains } of [
  { keep: "0", workspaceRemains: false },
  { keep: "1", workspaceRemains: true },
] as const) {
  test.skipIf(!linux)(`fails e2e for files left after cleanup (keep workspace: ${workspaceRemains})`, () =>
    withFixture(async (repositoryRoot) => {
      const uid = spyOn(process, "getuid").mockReturnValue((await lstat(repositoryRoot)).uid + 1);
      let workspace: string | undefined;
      try {
        const exit = await withEnvVar("KEEP_SCENARIO_DIRS", keep, () =>
          Effect.runPromiseExit(
            ScenarioContextFactory.e2e(
              { guideId: "ownership", scenarioId: "cleanup", render: false, repositoryRoot },
              (context) =>
                Effect.gen(function* () {
                  workspace = context.testDir;
                  const removed = join(context.testDir, "removed-by-cleanup");
                  const checkpoint = yield* context.deferCleanup([Effect.promise(() => rm(removed))], false);
                  checkpoint();
                  yield* Effect.promise(() => writeFile(removed, ""));
                  yield* Effect.promise(() => writeFile(join(context.testDir, "left-by-service"), ""));
                }),
            ),
          ),
        );
        expect(workspace).toBeDefined();
        expect(existsSync(workspace ?? "")).toBe(workspaceRemains);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const diagnostic = Cause.pretty(exit.cause);
          expect(diagnostic).toContain("left-by-service");
          expect(diagnostic).not.toContain("removed-by-cleanup");
        }
        const transcript = JSON.parse(
          await readFile(join(repositoryRoot, "dist/transcripts/guides/ownership/cleanup.json"), "utf8"),
        );
        expect(transcript).toMatchObject({ exitStatus: "fail", frames: [{ kind: "cleanup", exit: 0 }] });
      } finally {
        uid.mockRestore();
        if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
      }
    }),
  );
}

test.skipIf(!linux || hostUid === 0)("preserves the ownership failure when removal hits EACCES", () =>
  withFixture(async (repositoryRoot) => {
    const uid = spyOn(process, "getuid").mockReturnValue((await lstat(repositoryRoot)).uid + 1);
    let workspace: string | undefined;
    try {
      const exit = await withEnvVar("KEEP_SCENARIO_DIRS", "0", () =>
        Effect.runPromiseExit(
          ScenarioContextFactory.e2e(
            { guideId: "ownership", scenarioId: "restricted-dir", render: false, repositoryRoot },
            (context) =>
              Effect.promise(async () => {
                workspace = context.testDir;
                const locked = join(context.testDir, "locked");
                await mkdir(locked);
                await writeFile(join(locked, "file"), "");
                await chmod(locked, 0);
              }),
          ),
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons).toEqual([
          expect.objectContaining({ error: expect.any(ScenarioOwnershipError) }),
        ]);
        expect(Cause.pretty(exit.cause)).toContain("locked");
      }
      if (workspace !== undefined) {
        // The removal retry grants owner-write but still cannot traverse this directory.
        expect((await lstat(join(workspace, "locked"))).mode & 0o777).toBe(0o200);
      }
    } finally {
      uid.mockRestore();
      if (workspace !== undefined) {
        await chmod(join(workspace, "locked"), 0o700);
        await rm(workspace, { recursive: true, force: true });
      }
    }
  }),
);
