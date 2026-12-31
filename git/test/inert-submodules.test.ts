import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("inert submodules", () => {
  test.each([false, true])("matches Git's tree for a missing gitlink (skip-worktree: %s)", (skip) =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf");
      await f.file(leaf, "file", "leaf\n");
      f.commit(leaf);
      const source = await f.init("source");
      await f.file(source, "file", "root\n");
      f.commit(source);
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "sub");
      const base = f.commit(source);
      const control = join(f.root, "control");
      const target = join(f.root, "target");
      for (const path of [control, target]) f.git(f.root, "clone", "-q", "--no-local", source, path);
      for (const path of [source, control]) {
        if (skip) f.git(path, "update-index", "--skip-worktree", "sub");
        await rm(join(path, "sub"), { recursive: true });
      }
      expect(f.git(control, "status", "--short")).toBe(skip ? "" : " D sub");
      f.git(control, "add", "-u");
      const expectedTree = f.git(control, "write-tree");
      const pin = await run(pinGitWorktree(f.host, source));
      const inspected = await run(inspectGitWorktree(f.host, pin));
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 });
            if (patch.bytes !== 0)
              yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "write-tree")).toBe(expectedTree);
      expect(inspected.changed).toEqual(skip ? [] : ["sub"]);
      expect(inspected.submodules).toEqual([{ path: "sub", state: skip ? "unpopulated" : "missing" }]);
    }),
  );

  test("inspects an embedded submodule's edits, untracked files and moved HEAD without running its programs", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf");
      await f.file(leaf, "file", "before\n");
      const old = f.commit(leaf);
      await f.file(leaf, "file", "after\n");
      const newer = f.commit(leaf);
      const source = await f.init("source");
      const sub = join(source, "sub");
      f.git(source, "clone", "-q", "--no-local", leaf, sub);
      f.git(sub, "checkout", "--detach", "-q", old);
      await f.file(source, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./leaf\n');
      const baseCommit = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      const assertInert = await f.hostile(sub);
      const pin = await run(pinGitWorktree(f.host, source));
      const inspect = () => run(inspectGitWorktree(f.host, pin));

      expect(await inspect()).toMatchObject({ changed: [], submodules: [{ path: "sub", state: "clean" }] });
      await f.file(sub, "file", "edited\n");
      expect(await inspect()).toMatchObject({
        changed: ["sub"],
        submodules: [{ path: "sub", state: "changed" }],
      });
      await f.file(sub, "file", "before\n");
      await f.file(sub, "extra", "untracked\n");
      expect(await inspect()).toMatchObject({ changed: ["sub"], untracked: ["sub/extra"] });
      await rm(join(sub, "extra"));
      f.git(sub, "-c", "core.hooksPath=", "-c", "core.fsmonitor=false", "read-tree", "--reset", "-u", newer);
      await f.file(sub, ".git/HEAD", `${newer}\n`);
      expect(await inspect()).toMatchObject({
        changed: ["sub"],
        submodules: [{ path: "sub", state: "changed" }],
      });
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
            yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "ls-files", "--stage", "sub")).toBe(`160000 ${newer} 0\tsub`);
      await assertInert();
    }));

  for (const layout of ["symlink", "commondir", "core.worktree"] as const) {
    test.skipIf(layout === "symlink" && process.platform === "win32")(
      `refuses an embedded submodule with redirected ${layout}`,
      () =>
        withGitFixture(async (f) => {
          const leaf = await f.init("leaf");
          await f.file(leaf, "file", "leaf\n");
          f.commit(leaf);
          const source = await f.init("source");
          const sub = join(source, "sub");
          f.git(source, "clone", "-q", "--no-local", leaf, sub);
          f.commit(source);
          const metadata = join(sub, ".git");
          if (layout === "symlink") {
            const elsewhere = join(f.root, "metadata");
            await rename(metadata, elsewhere);
            await symlink(elsewhere, metadata);
          } else if (layout === "commondir") {
            await f.file(metadata, "commondir", `${join(leaf, ".git")}\n`);
          } else {
            f.git(sub, "config", "core.worktree", leaf);
          }
          const pin = await run(pinGitWorktree(f.host, source));
          await expect(run(inspectGitWorktree(f.host, pin))).rejects.toMatchObject({
            reason: "git-redirected",
          });
        }),
    );
  }

  test.each([true, false])(
    "exports a cached gitlink deletion only when the directory is empty (populated: %s)",
    (populated) =>
      withGitFixture(async (f) => {
        const leaf = await f.init("leaf");
        await f.file(leaf, "file", "leaf\n");
        f.commit(leaf);
        const source = await f.init("source");
        await f.file(source, "file", "root\n");
        const beforeSubmodule = f.commit(source);
        f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "sub");
        const base = f.commit(source);
        const target = join(f.root, "target");
        f.git(f.root, "clone", "-q", "--no-local", source, target);
        if (!populated) f.git(source, "submodule", "deinit", "-f", "--", "sub");
        f.git(source, "rm", "--cached", "-q", "sub");
        const pin = await run(pinGitWorktree(f.host, source));

        const exportPatch = (baseCommit: string) =>
          run(
            Effect.scoped(
              Effect.gen(function* () {
                const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
                if (!populated)
                  yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
              }),
            ),
          );
        if (populated) {
          await expect(exportPatch(beforeSubmodule)).rejects.toMatchObject({
            reason: "unrepresentable",
            paths: ["sub"],
          });
        } else {
          await exportPatch(base);
          expect(f.git(target, "ls-files", "--stage", "sub")).toBe("");
        }
      }),
  );

  test("reports a repository hidden in a submodule's tracked folder", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf");
      await f.file(leaf, "module/README", "tracked\n");
      f.commit(leaf);
      const source = await f.init("source");
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "sub");
      const baseCommit = f.commit(source);
      f.git(join(source, "sub", "module"), "init", "-q");
      const pin = await run(pinGitWorktree(f.host, source));

      expect(await run(inspectGitWorktree(f.host, pin))).toMatchObject({
        changed: ["sub"],
        nestedRepositories: ["sub/module"],
      });
      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 }))),
      ).rejects.toMatchObject({ reason: "unrepresentable", paths: ["sub"] });
    }));

  test("names each submodule whose Git data remains, however deep its name", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf");
      await f.file(leaf, "file", "leaf\n");
      f.commit(leaf);
      const source = await f.init("source");
      await f.file(source, "file", "root\n");
      f.commit(source);
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "top");
      for (const path of ["vendor/one", "vendor/objects", "vendor/deep/two"]) {
        const modules = join(source, ".git", "modules", path);
        await f.file(modules, "HEAD", "ref: refs/heads/main\n");
        await mkdir(join(modules, "objects"));
        await mkdir(join(modules, "refs"));
      }
      const pin = await run(pinGitWorktree(f.host, source));
      const metadata = async () => (await run(inspectGitWorktree(f.host, pin))).submoduleMetadata;

      expect(await metadata()).toEqual(["top", "vendor/deep/two", "vendor/objects", "vendor/one"]);
      await rm(join(source, ".git/modules/vendor/one"), { recursive: true });
      await rm(join(source, ".git/modules/vendor/deep/two"), { recursive: true });
      expect(await metadata()).toEqual(["top", "vendor/objects"]);
      await writeFile(join(source, ".git/modules/vendor/deep/notes"), "not a repository\n");
      expect(await metadata()).toEqual(["top", "vendor/deep/notes", "vendor/objects"]);
    }));

  test("reports nested submodule edits, loose files, and ignored paths without invoking their Git config", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf-source");
      await f.file(leaf, "tracked", "leaf\n");
      await f.file(leaf, ".gitignore", "café.local\n");
      f.commit(leaf);
      const middle = await f.init("middle-source");
      await f.file(middle, "tracked", "middle\n");
      f.commit(middle);
      f.git(middle, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "leaf");
      f.commit(middle);
      const source = await f.init("parent");
      await f.file(source, "tracked", "parent\n");
      f.commit(source);
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", middle, "middle");
      const base = f.commit(source);
      const sub = join(source, "middle");
      const nested = join(sub, "leaf");
      const assertParentInert = await f.hostile(source);
      const assertMiddleInert = await f.hostile(sub);
      const pin = await run(pinGitWorktree(f.host, source));
      const inspect = () => run(inspectGitWorktree(f.host, pin));

      const clean = await inspect();
      expect(clean.submodules).toEqual([
        { path: "middle", state: "clean" },
        { path: "middle/leaf", state: "unpopulated" },
      ]);
      expect(clean.submoduleMetadata).toEqual(["middle"]);
      await f.file(nested, "loose", "not in Git\n");
      const extra = await inspect();
      expect(extra.changed).toEqual(["middle"]);
      expect(extra.untracked).toEqual(["middle/leaf/loose"]);
      expect(extra.submodules).toEqual([
        { path: "middle", state: "changed" },
        { path: "middle/leaf", state: "unpopulated" },
      ]);
      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 }))),
      ).rejects.toMatchObject({
        reason: "unrepresentable",
        paths: ["middle/leaf"],
      });
      await rename(join(nested, "loose"), join(f.root, "loose"));
      // Initialize through a fixture command with its hooks explicitly disabled.
      f.git(
        sub,
        "-c",
        "core.hooksPath=",
        "-c",
        "core.fsmonitor=",
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
      );
      const assertLeafInert = await f.hostile(nested);
      await f.file(nested, "café.local", "ignored leaf\n");
      const ignored = await inspect();
      expect(ignored.ignored).toEqual(["middle/leaf/café.local"]);
      expect(ignored.untracked).toEqual([]);
      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 }))),
      ).rejects.toMatchObject({ reason: "unrepresentable", paths: ["middle"] });
      await rm(join(nested, "café.local"));
      await f.file(nested, "tracked", "edited leaf\n");
      const edited = await inspect();
      expect(edited.submodules).toEqual([
        { path: "middle", state: "changed" },
        { path: "middle/leaf", state: "changed" },
      ]);
      expect(edited.submoduleMetadata).toEqual(["middle", "middle/leaf"]);
      await assertParentInert();
      await assertMiddleInert();
      await assertLeafInert();
    }));

  test("exports a moved gitlink but refuses a redirected submodule gitfile", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf-source");
      await f.file(leaf, "file", "old\n");
      const old = f.commit(leaf);
      const source = await f.init("parent");
      await f.file(source, "file", "parent\n");
      f.commit(source);
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "sub");
      const base = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      const sub = join(source, "sub");
      await f.file(sub, "file", "new\n");
      const newer = f.commit(sub);
      const assertParentInert = await f.hostile(source);
      const assertSubInert = await f.hostile(sub);
      const pin = await run(pinGitWorktree(f.host, source));

      expect((await run(inspectGitWorktree(f.host, pin))).submodules).toEqual([
        { path: "sub", state: "changed" },
      ]);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 });
            yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "ls-files", "--stage", "sub")).toBe(`160000 ${newer} 0\tsub`);
      expect(f.git(source, "-c", "core.fsmonitor=", "ls-files", "--stage", "sub")).toBe(
        `160000 ${old} 0\tsub`,
      );
      const gitfile = join(sub, ".git");
      const original = await readFile(gitfile);
      await writeFile(gitfile, `gitdir: ${join(leaf, ".git")}\n`);
      await expect(run(inspectGitWorktree(f.host, pin))).rejects.toMatchObject({
        reason: "git-redirected",
        paths: ["sub"],
      });
      await writeFile(gitfile, original);
      await assertParentInert();
      await assertSubInert();
    }));

  for (const sub of ["sub", '"sub']) {
    test.skipIf(sub.startsWith('"') && process.platform === "win32")(
      `reports loose files that native status hides in the uninitialized submodule ${sub}`,
      () =>
        withGitFixture(async (f) => {
          const leaf = await f.init("leaf");
          await f.file(leaf, "file", "leaf\n");
          f.commit(leaf);
          const baseRepo = await f.init("base");
          await f.file(baseRepo, "file", "root\n");
          f.commit(baseRepo);
          f.git(baseRepo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, sub);
          const baseCommit = f.commit(baseRepo);
          const source = join(f.root, "source");
          f.git(f.root, "clone", "-q", "--no-local", baseRepo, source);
          await f.file(source, `${sub}/loose`, "keep\n");
          expect(f.git(source, "status", "--short", "--ignored")).toBe("");
          const assertInert = await f.hostile(source);
          const pin = await run(pinGitWorktree(f.host, source));

          const result = await run(inspectGitWorktree(f.host, pin));
          const quoted = sub.startsWith('"');
          const label = quoted ? '"\\"sub"' : "sub";
          expect(result.untracked).toEqual([quoted ? '"\\"sub/loose"' : "sub/loose"]);
          expect(result.submodules).toEqual([{ path: label, state: "unpopulated" }]);
          await expect(
            run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 }))),
          ).rejects.toMatchObject({ reason: "unrepresentable", paths: [label] });
          await assertInert();
        }),
    );
  }
});
