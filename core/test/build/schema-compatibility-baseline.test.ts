import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { at, change } from "./fixtures/exception-drafts.ts";
import {
  CHECK_MODULE_PATH,
  FixtureCommandError,
  callExport,
  captureFailure,
  cleanupRepositories,
  commit,
  expectInputFailure,
  field,
  git,
  installGitShim,
  makeRepository,
  regenerate,
  runFixtureCommand,
  unavailableFamilies,
  worktreeCount,
  writeFixtureFile,
} from "./fixtures/schema-baseline-fixture.ts";

afterEach(async () => {
  await cleanupRepositories();
});

const exceptionText = (justification: string, digit: string): string =>
  JSON.stringify({ justification, changes: [change(digit, at("schema:Fixture"))] });

type RepositoryFixture = Awaited<ReturnType<typeof makeRepository>>;

const commitOn = async (
  fixture: RepositoryFixture,
  from: string,
  files: Readonly<Record<string, string>>,
): Promise<string> => {
  await git(fixture, "checkout", "-q", "--detach", from);
  for (const [path, content] of Object.entries(files)) await writeFixtureFile(fixture.root, path, content);
  return commit(fixture, `files on ${from}`);
};

const artifactsFrom = (result: unknown): Map<unknown, unknown> => {
  const artifacts = field(result, "artifacts");
  expect(artifacts).toBeInstanceOf(Map);
  if (!(artifacts instanceof Map)) throw new FixtureCommandError("read artifacts", "expected Map");
  return artifacts;
};

describe("isolated schema compatibility baseline regeneration", () => {
  test("regenerates published families and skips internal stores when their base generator is missing", async () => {
    // Given: alpha at the base commit and a beta generator in the head checkout.
    const fixture = await makeRepository();

    // When: the base artifacts are regenerated.
    const result = await regenerate({ baseRef: fixture.baseRef, env: fixture.env, repoRoot: fixture.root });

    // Then: both artifacts came from alpha and the temporary worktree was removed.
    const artifacts = artifactsFrom(result);
    expect(field(field(artifacts.get("schema:Fixture"), "schema"), "const")).toBe("alpha");
    expect(field(field(artifacts.get("command:fixture"), "schema"), "const")).toBe("alpha");
    expect(unavailableFamilies(result)).toEqual(["persisted"]);
    expect(await worktreeCount(fixture)).toBe(1);
  }, 30_000);

  test("fails closed when base dependency installation fails and cleans its worktree", async () => {
    // Given: a zero-dependency base whose install lifecycle exits nonzero.
    const fixture = await makeRepository();
    await writeFixtureFile(
      fixture.root,
      "package.json",
      '{"name":"schema-fixture","private":true,"scripts":{"codegen:schema-snapshot":"bun run scripts/build-schema-snapshot.ts","preinstall":"exit 19"}}\n',
    );
    await rm(join(fixture.root, "bun.lock"));
    await runFixtureCommand(fixture.root, fixture.env, [
      "bun",
      "install",
      "--lockfile-only",
      "--ignore-scripts",
    ]);
    const baseRef = await commit(fixture, "failing install");

    // When: regeneration attempts to install the base checkout.
    const failure = await captureFailure(() =>
      regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root }),
    );

    // Then: a typed, base-specific failure is returned and no worktree leaks.
    await expectInputFailure(failure, baseRef);
    expect(await worktreeCount(fixture)).toBe(1);
  }, 30_000);

  test("fails closed when the base generator fails and cleans its worktree", async () => {
    // Given: a valid base generator configured to exit nonzero.
    const fixture = await makeRepository();
    const env = { ...fixture.env, FAIL_GENERATOR: "1" };

    // When: regeneration executes the base generator.
    const failure = await captureFailure(() =>
      regenerate({ baseRef: fixture.baseRef, env, repoRoot: fixture.root }),
    );

    // Then: a typed, base-specific failure is returned and no worktree leaks.
    await expectInputFailure(failure, fixture.baseRef);
    expect(await worktreeCount(fixture)).toBe(1);
  }, 30_000);

  test("skips all families exactly when history predates their generators without a worktree", async () => {
    // Given: a historical base with no schema snapshot generator and one current surface per family.
    const fixture = await makeRepository();
    const current = new Map([
      ["schema:Fixture", { surface: "schema:Fixture", polarity: "strict" as const, schema: {} }],
      ["command:fixture", { surface: "command:fixture", polarity: "output" as const, schema: {} }],
      [
        "persisted:scratch-registry",
        { surface: "persisted:scratch-registry", polarity: "input" as const, schema: {} },
      ],
    ]);
    const countBefore = await worktreeCount(fixture);

    // When: the historical base is regenerated.
    const result = await regenerate({
      baseRef: fixture.historicalRef,
      env: fixture.env,
      repoRoot: fixture.root,
    });

    // Then: sdk and command skips each count one surface, without creating a worktree.
    const artifacts = artifactsFrom(result);
    expect(artifacts.size).toBe(0);
    const families = unavailableFamilies(result);
    expect(families).toEqual(["sdk", "command", "persisted"]);
    const notices = await callExport(CHECK_MODULE_PATH, "skippedFamilyNotices", [
      current,
      fixture.historicalRef,
      families,
    ]);
    expect(notices).toEqual([
      {
        family: "sdk",
        count: 1,
        generatorPath: "scripts/build-schema-snapshot.ts",
        baseRef: fixture.historicalRef,
      },
      {
        family: "command",
        count: 1,
        generatorPath: "scripts/build-schema-snapshot.ts",
        baseRef: fixture.historicalRef,
      },
      {
        family: "persisted",
        count: 1,
        generatorPath: "scripts/build-persisted-schema-snapshot.ts",
        baseRef: fixture.historicalRef,
      },
    ]);
    expect(await worktreeCount(fixture)).toBe(countBefore);
  }, 30_000);

  test("fails closed when the historical generator probe fails operationally", async () => {
    // Given: a valid base ref whose git tree probe exits nonzero.
    const fixture = await makeRepository();
    const countBefore = await worktreeCount(fixture);
    const shim = await installGitShim(fixture, { mode: "fail-ls-tree" });

    // When: regeneration probes for the historical generator.
    const failure = await captureFailure(() =>
      regenerate({ baseRef: fixture.baseRef, env: shim.env, repoRoot: fixture.root }),
    );

    // Then: the operational failure is typed and does not masquerade as historical absence.
    await expectInputFailure(failure, fixture.baseRef);
    expect(await worktreeCount(fixture)).toBe(countBefore);
  }, 30_000);

  test("reads artifacts, store versions, and exceptions at the commit the mutable base ref named", async () => {
    // Given: a branch at alpha with store version 3 and one exception, which moves after resolution to a
    // commit with store version 9 and another exception.
    const fixture = await makeRepository();
    const head = await git(fixture, "rev-parse", "HEAD");
    const versionPath = "container-runtime/src/applied-state-migrate.ts";
    const baseSha = await commitOn(fixture, fixture.baseRef, {
      [versionPath]: "export const APPLIED_STATE_VERSION = 3;\n",
      "sdk/compatibility-exceptions/base.json": exceptionText("At the base.", "a"),
    });
    const mutationTarget = await commitOn(fixture, head, {
      [versionPath]: "export const APPLIED_STATE_VERSION = 9;\n",
      "sdk/compatibility-exceptions/moved.json": exceptionText("After the move.", "b"),
    });
    const mutableRef = "refs/heads/moving-base";
    await git(fixture, "branch", "moving-base", baseSha);
    const shim = await installGitShim(fixture, {
      mode: "move-ref-after-resolution",
      mutableRef,
      mutationTarget,
    });

    // When: the baseline is loaded from the moving ref.
    const result = await regenerate({ baseRef: mutableRef, env: shim.env, repoRoot: fixture.root });

    // Then: every base input came from the commit resolved first.
    const artifacts = artifactsFrom(result);
    expect(field(field(artifacts.get("schema:Fixture"), "schema"), "const")).toBe("alpha");
    expect(field(result, "commitSha")).toBe(baseSha);
    expect(field(result, "storeVersions")).toEqual({ "applied-state": 3 });
    expect(field(result, "exceptionFiles")).toEqual([
      expect.objectContaining({ path: "sdk/compatibility-exceptions/base.json" }),
    ]);
    const commands = (await Bun.file(shim.logPath).text()).trim().split("\n");
    expect(commands).toContain(
      `ls-tree -z --full-tree --name-only ${baseSha} -- scripts/build-schema-snapshot.ts scripts/build-persisted-schema-snapshot.ts`,
    );
    expect(
      commands.some(
        (command) => command.startsWith("worktree add --detach ") && command.endsWith(` ${baseSha}`),
      ),
    ).toBe(true);
  }, 30_000);

  test("reads only the exception files committed at the base", async () => {
    // Given: a base holding one exception file and the directory README.
    const fixture = await makeRepository();
    const baseRef = await commitOn(fixture, fixture.historicalRef, {
      "sdk/compatibility-exceptions/v2.reviewed_1-a.json": exceptionText("Reviewed at the base.", "c"),
      "sdk/compatibility-exceptions/README.md": "# Exceptions\n",
    });

    // When: the baseline is loaded.
    const result = await regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root });

    // Then: the one JSON file is parsed with its justification.
    expect(field(result, "exceptionFiles")).toEqual([
      expect.objectContaining({
        path: "sdk/compatibility-exceptions/v2.reviewed_1-a.json",
        justification: "Reviewed at the base.",
      }),
    ]);
  }, 30_000);

  test("inherits no exceptions from a base without the directory", async () => {
    // Given: a base that predates the exception directory.
    const fixture = await makeRepository();

    // When: the baseline is loaded.
    const result = await regenerate({
      baseRef: fixture.historicalRef,
      env: fixture.env,
      repoRoot: fixture.root,
    });

    // Then: nothing is inherited.
    expect(field(result, "exceptionFiles")).toEqual([]);
  }, 30_000);

  test.each([
    [
      "a *.json entry that is a symlink",
      "sdk/compatibility-exceptions/link.json",
      "target.json",
      "regular file",
    ],
    [
      "an exceptions directory that is a symlink",
      "sdk/compatibility-exceptions",
      "../elsewhere",
      "directory",
    ],
  ])(
    "fails closed on %s at the base",
    async (_label, linkPath, target, refused) => {
      // Given: a base whose exception directory or one of its entries is a symlink.
      const fixture = await makeRepository();
      await git(fixture, "checkout", "-q", "--detach", fixture.historicalRef);
      await writeFixtureFile(fixture.root, "elsewhere/a.json", exceptionText("Elsewhere.", "d"));
      await writeFixtureFile(
        fixture.root,
        "sdk/compatibility-exceptions/target.json",
        exceptionText("Real.", "e"),
      );
      if (linkPath === "sdk/compatibility-exceptions") {
        await rm(join(fixture.root, linkPath), { recursive: true });
      }
      await runFixtureCommand(fixture.root, fixture.env, ["ln", "-s", target, join(fixture.root, linkPath)]);
      const baseRef = await commit(fixture, "symlinked exceptions");

      // When: the baseline is loaded.
      const failure = await captureFailure(() =>
        regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root }),
      );

      // Then: a typed failure names the base and the shape it refused.
      await expectInputFailure(failure, baseRef);
      expect(field(failure, "message")).toContain(`is not a ${refused}`);
    },
    30_000,
  );

  test.each([
    ["an uppercase .JSON name", "sdk/compatibility-exceptions/ABC.JSON"],
    ["a name with a tab", "sdk/compatibility-exceptions/a\tb.json"],
  ])(
    "fails closed on %s at the base",
    async (_label, path) => {
      // Given: a base holding a valid exception under a name outside the file-name rule.
      const fixture = await makeRepository();
      const baseRef = await commitOn(fixture, fixture.historicalRef, {
        [path]: exceptionText("Reviewed.", "f"),
      });

      // When: the baseline is loaded.
      const failure = await captureFailure(() =>
        regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root }),
      );

      // Then: a typed failure names the base and the entry's whole name.
      await expectInputFailure(failure, baseRef);
      expect(field(failure, "message")).toContain(
        JSON.stringify(`${path} at schema compatibility base ${baseRef}`),
      );
    },
    30_000,
  );

  test("fails closed on a malformed exception file at the base", async () => {
    // Given: a base whose exception file has no changes.
    const fixture = await makeRepository();
    const baseRef = await commitOn(fixture, fixture.historicalRef, {
      "sdk/compatibility-exceptions/broken.json": '{"justification":"x","changes":[]}',
    });

    // When: the baseline is loaded.
    const failure = await captureFailure(() =>
      regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root }),
    );

    // Then: a typed failure names the base.
    await expectInputFailure(failure, baseRef);
  }, 30_000);

  test("rejects an unresolvable base ref without creating a worktree", async () => {
    // Given: an isolated repository and a base ref that does not resolve.
    const fixture = await makeRepository();
    const baseRef = "refs/heads/missing-base";
    const countBefore = await worktreeCount(fixture);

    // When: regeneration resolves the missing base.
    const failure = await captureFailure(() =>
      regenerate({ baseRef, env: fixture.env, repoRoot: fixture.root }),
    );

    // Then: a typed, base-specific failure is returned without creating a worktree.
    await expectInputFailure(failure, baseRef);
    expect(await worktreeCount(fixture)).toBe(countBefore);
  }, 30_000);
});
