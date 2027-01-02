import { expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { uninitializedWorkspaceContent } from "@lando/git/workspace-repository";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeEngineGitHost } from "../../src/services/git-host.ts";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

const services = "  web:\n    type: nginx\n";
const smallClaim = { cpus: 0.125, memoryBytes: 256 * 1024 ** 2 };

test("createWorkspace reports unpopulated submodules and Git LFS pointer files with commands and warnings", async () => {
  const events: LandoEvent[] = [];
  await withLocalFixture(
    { services, routes: false, onEvent: (event) => events.push(event) },
    async (fixture) => {
      // Create a sibling repository to register as a submodule in the project.
      const subOrigin = join(fixture.parent, "sub-origin");
      await mkdir(subOrigin, { recursive: true });
      fixture.git(subOrigin, "init", "-q", "--initial-branch=main");
      await writeFile(join(subOrigin, "lib.txt"), "submodule library\n");
      fixture.git(subOrigin, "add", "-A");
      fixture.git(subOrigin, "commit", "-qm", "sub init");
      const subCommit = fixture.git(subOrigin, "rev-parse", "HEAD");

      // Add an unpopulated submodule gitlink and a Git LFS pointer to the project commit.
      await fixture.projectFile(
        ".gitmodules",
        `[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ${subOrigin}\n`,
      );
      await fixture.projectFile(".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12345\n`;
      await fixture.projectFile("assets/hero.bin", pointer);
      fixture.git(fixture.projectRoot, "add", ".gitmodules", ".gitattributes", "assets/hero.bin");
      fixture.git(
        fixture.projectRoot,
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${subCommit},vendor/lib`,
      );
      await mkdir(join(fixture.projectRoot, "vendor", "lib"), { recursive: true });
      fixture.git(fixture.projectRoot, "commit", "-qm", "add submodule and lfs pointer");

      const location = await Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));
      const local = await Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));
      const created = await Effect.runPromise(
        fixture.provide(local.create({ name: "with-content", ref: "HEAD", ...smallClaim })),
      );

      expect(created.details?.uninitialized).toEqual({
        submodules: ["vendor/lib"],
        lfsFiles: ["assets/hero.bin"],
      });
      const warnings = events.filter(
        (event) =>
          event._tag === "message.warn" &&
          typeof event.code === "string" &&
          event.code.startsWith("LANDO_WORKSPACE_"),
      );
      expect(warnings).toEqual([
        expect.objectContaining({
          code: "LANDO_WORKSPACE_UNINITIALIZED_SUBMODULES",
          remediation: expect.stringContaining("git submodule update --init --recursive"),
          context: { workspace: "with-content", count: "1" },
        }),
        expect.objectContaining({
          code: "LANDO_WORKSPACE_LFS_POINTERS",
          remediation: expect.stringContaining("git lfs pull"),
          context: { workspace: "with-content", count: "1" },
        }),
      ]);
    },
  );
});

test("createWorkspace also warns on uninitialized submodules and LFS pointers when activation fails after checkout", async () => {
  const events: LandoEvent[] = [];
  await withLocalFixture(
    {
      services,
      routes: false,
      onEvent: (event) => events.push(event),
      onApply: (phase) =>
        phase === "before"
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: ProviderId.make("test"),
                operation: "apply",
                message: "Simulated activation failure after checkout.",
                remediation: "Retry start.",
              }),
            )
          : Effect.void,
    },
    async (fixture) => {
      const subOrigin = join(fixture.parent, "sub-fail-origin");
      await mkdir(subOrigin, { recursive: true });
      fixture.git(subOrigin, "init", "-q", "--initial-branch=main");
      await writeFile(join(subOrigin, "lib.txt"), "submodule library\n");
      fixture.git(subOrigin, "add", "-A");
      fixture.git(subOrigin, "commit", "-qm", "sub init");
      const subCommit = fixture.git(subOrigin, "rev-parse", "HEAD");

      // Declare LFS filter in .git/info/attributes (copied into workspace info/attributes) without .gitattributes.
      await writeFile(
        join(fixture.projectRoot, ".git", "info", "attributes"),
        "*.bin filter=lfs diff=lfs merge=lfs -text\n",
      );
      await fixture.projectFile(
        ".gitmodules",
        `[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ${subOrigin}\n`,
      );
      const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 54321\n`;
      await fixture.projectFile("assets/model.bin", pointer);
      fixture.git(fixture.projectRoot, "add", ".gitmodules", "assets/model.bin");
      fixture.git(
        fixture.projectRoot,
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${subCommit},vendor/lib`,
      );
      await mkdir(join(fixture.projectRoot, "vendor", "lib"), { recursive: true });
      fixture.git(fixture.projectRoot, "commit", "-qm", "add submodule and info/attributes lfs pointer");

      const location = await Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));
      const local = await Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));
      const error = await Effect.runPromise(
        Effect.flip(fixture.provide(local.create({ name: "activate-fails", ref: "HEAD", ...smallClaim }))),
      );
      expect(error).toMatchObject({ _tag: "ProviderUnavailableError" });

      const warnings = events.filter(
        (event) =>
          event._tag === "message.warn" &&
          typeof event.code === "string" &&
          event.code.startsWith("LANDO_WORKSPACE_"),
      );
      expect(warnings).toEqual([
        expect.objectContaining({
          code: "LANDO_WORKSPACE_UNINITIALIZED_SUBMODULES",
          remediation: expect.stringContaining("git submodule update --init --recursive"),
          context: { workspace: "activate-fails", count: "1" },
        }),
        expect.objectContaining({
          code: "LANDO_WORKSPACE_LFS_POINTERS",
          remediation: expect.stringContaining("git lfs pull"),
          context: { workspace: "activate-fails", count: "1" },
        }),
      ]);
    },
  );
});

test("uninitializedWorkspaceContent uses a private Git view: ignores container .git/config and rejects symlinked info/attributes", async () => {
  await withLocalFixture({ services, routes: false }, async (fixture) => {
    await fixture.projectFile(".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"c".repeat(64)}\nsize 999\n`;
    await fixture.projectFile("assets/data.bin", pointer);
    fixture.git(fixture.projectRoot, "add", ".gitattributes", "assets/data.bin");
    fixture.git(fixture.projectRoot, "commit", "-qm", "add lfs pointer");

    const location = await Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));
    const local = await Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));
    const created = await Effect.runPromise(
      fixture.provide(local.create({ name: "private-view", ...smallClaim })),
    );
    const folder = created.receipt.workspace?.directory;
    if (folder === undefined) throw new Error("Expected workspace folder.");

    // Simulate a malicious container editing the workspace's `.git/config` with a hook/fsmonitor/filter.
    const marker = join(fixture.parent, "container-pwned");
    await appendFile(
      join(folder, ".git", "config"),
      `\n[core]\n\tfsmonitor = touch ${JSON.stringify(marker)}\n[filter "lfs"]\n\tclean = touch ${JSON.stringify(marker)}\n`,
    );

    const inspected = await Effect.runPromise(
      fixture.provide(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeEngineGitHost();
            const pin = yield* pinGitWorktree(host, folder);
            return yield* uninitializedWorkspaceContent(host, pin);
          }),
        ),
      ),
    );
    expect(inspected).toEqual({ submodules: [], lfsFiles: ["assets/data.bin"] });
    expect(await Bun.file(marker).exists()).toBe(false);

    // Simulate a container replacing `.git/info/attributes` with a symlink: O_NOFOLLOW must refuse it.
    const secret = join(fixture.parent, "outside-secret");
    await writeFile(secret, "*.bin filter=lfs\n");
    await symlink(secret, join(folder, ".git", "info", "attributes"));
    const refused = await Effect.runPromise(
      Effect.flip(
        fixture.provide(
          Effect.scoped(
            Effect.gen(function* () {
              const host = yield* makeEngineGitHost();
              const pin = yield* pinGitWorktree(host, folder);
              return yield* uninitializedWorkspaceContent(host, pin);
            }),
          ),
        ),
      ),
    );
    expect(refused).toMatchObject({ _tag: "GitRepositoryError", reason: "git-redirected" });
  });
});

test("createWorkspace reports no uninitialized content or warnings for an ordinary repository", async () => {
  const events: LandoEvent[] = [];
  await withLocalFixture(
    { services, routes: false, onEvent: (event) => events.push(event) },
    async (fixture) => {
      const location = await Effect.runPromise(fixture.provide(whereAmI(fixture.projectRoot)));
      const local = await Effect.runPromise(fixture.provide(openLocalWorkspaces(location)));
      const created = await Effect.runPromise(
        fixture.provide(local.create({ name: "plain-ws", ...smallClaim })),
      );
      expect(created.details?.uninitialized).toBeUndefined();
      expect(
        events.filter(
          (event) =>
            event._tag === "message.warn" &&
            typeof event.code === "string" &&
            event.code.startsWith("LANDO_WORKSPACE_"),
        ),
      ).toEqual([]);
    },
  );
});
