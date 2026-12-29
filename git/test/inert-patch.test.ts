import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, readFile, readdir, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Stream } from "effect";
import { createWorkspaceRepository } from "../src/workspace-repository.ts";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const noGit = Bun.which("git") === null;

const lfsPointer = (data: string) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${new Bun.CryptoHasher("sha256")
    .update(data)
    .digest("hex")}\nsize ${Buffer.byteLength(data)}\n`;

describe.skipIf(noGit)("inert checkout patches", () => {
  for (const change of ["none", "adjacent", "edited", "mode", "deleted", "oversized blob"] as const) {
    test.skipIf(change === "mode" && process.platform === "win32")(
      `keeps unchanged LFS pointers and refuses changed filtered files (${change})`,
      () =>
        withGitFixture(async (f) => {
          const source = await f.init("source");
          f.git(source, "config", "core.fileMode", "true");
          const data = "checked-out asset\n";
          const pointer = lfsPointer(data) + (change === "oversized blob" ? "\n".repeat(1024) : "");
          const otherData = "another checked-out asset\n";
          const otherPointer = lfsPointer(otherData);
          await f.file(source, ".gitattributes", "asset* filter=lfs -text\n");
          const path = await f.file(source, "asset", pointer);
          if (change === "adjacent") await f.file(source, "asset2", otherPointer);
          await f.file(source, "normal", "before\n");
          const baseCommit = f.commit(source);
          const target = join(f.root, "target");
          f.git(f.root, "clone", "-q", "--no-local", source, target);
          const assertInert = await f.hostile(source);
          f.git(
            source,
            "config",
            "filter.lfs.process",
            f.git(source, "config", "--get", "filter.marker.process"),
          );
          await writeFile(path, change === "edited" ? "different asset!!\n" : data);
          if (change === "mode") await chmod(path, 0o755);
          if (change === "deleted") await rm(path);
          if (change === "adjacent") {
            await f.file(source, "asset2", otherData);
            await f.file(source, "normal", "after\n");
          }
          const pin = await run(pinGitWorktree(f.host, source));
          const inspect = () => run(inspectGitWorktree(f.host, pin));
          const patch = createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
          if (change === "edited" || change === "mode" || change === "oversized blob") {
            expect((await inspect()).changed).toEqual(["asset"]);
            await expect(run(Effect.scoped(patch))).rejects.toMatchObject({
              reason: "unrepresentable",
              paths: ["asset"],
              message: expect.stringMatching(/external Git filter.*commit.*with Git/iu),
            });
          } else {
            const patchText = await run(
              Effect.scoped(
                Effect.gen(function* () {
                  const exported = yield* patch;
                  if (exported.bytes !== 0)
                    yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", exported.path));
                  return yield* Effect.promise(() => readFile(exported.path, "utf8"));
                }),
              ),
            );
            expect((await inspect()).changed).toEqual(
              change === "none" ? [] : change === "adjacent" ? ["normal"] : ["asset"],
            );
            if (change === "none") expect(patchText).toBe("");
            if (change === "adjacent") {
              expect(f.git(target, "show", ":normal")).toBe("after");
              expect(patchText).not.toContain("a/asset");
              expect(f.git(target, "show", ":asset2")).toBe(otherPointer.trimEnd());
            }
            if (change === "deleted") expect(f.git(target, "ls-files", "asset")).toBe("");
            else expect(f.git(target, "show", ":asset")).toBe(pointer.trimEnd());
          }
          await assertInert();
        }),
    );
  }

  test("recognizes downloaded and edited LFS files on a host without Git LFS", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, ".gitattributes", "asset* filter=lfs -text\n");
      await f.file(source, "asset", lfsPointer("downloaded\n"));
      await f.file(source, "asset-edited", lfsPointer("other\n"));
      const baseCommit = f.commit(source);
      await f.file(source, "asset", "downloaded\n");
      const pin = await run(pinGitWorktree(f.host, source));
      const patch = createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });

      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);
      expect((await run(Effect.scoped(patch))).bytes).toBe(0);

      await f.file(source, "asset-edited", "edited\n");
      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["asset-edited"]);
      await expect(run(Effect.scoped(patch))).rejects.toMatchObject({
        reason: "unrepresentable",
        paths: ["asset-edited"],
      });
    }));

  test.each([false, true])("exports LFS pointers nobody downloaded (Git LFS on the host: %s)", (installed) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, ".gitattributes", "asset* filter=lfs -text\n");
      await f.file(source, "asset", lfsPointer("first\n"));
      await f.file(source, "asset-moved", lfsPointer("moved\n"));
      const baseCommit = f.commit(source);
      f.git(source, "mv", "asset-moved", "asset-new");
      await f.file(source, "asset", lfsPointer("second\n"));
      if (installed) f.git(source, "config", "filter.lfs.clean", "git-lfs clean -- %f");
      const pin = await run(pinGitWorktree(f.host, source));

      const text = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const { path } = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
            return yield* Effect.promise(() => readFile(path, "utf8"));
          }),
        ),
      );

      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      await writeFile(join(f.root, "changes.patch"), text);
      f.git(target, "apply", "--index", join(f.root, "changes.patch"));
      expect(await readFile(join(target, "asset"), "utf8")).toBe(lfsPointer("second\n"));
      expect(await readFile(join(target, "asset-new"), "utf8")).toBe(lfsPointer("moved\n"));
      expect(f.git(target, "ls-files")).toBe(".gitattributes\nasset\nasset-new");
    }),
  );

  test.each([false, true])(
    "refuses filter-controlled plaintext before writing a patch (submodule: %s)",
    (nested) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        const root = nested ? await f.init("leaf") : source;
        await f.file(
          root,
          ".gitattributes",
          "secret filter=Secret.Driver\nraw filter=secret.driver\nasset filter=lfs -text\n",
        );
        await f.file(root, "secret", "ciphertext\n");
        await f.file(root, "raw", "before\n");
        const assetData = "asset bytes in a submodule";
        if (nested) await f.file(root, "asset", lfsPointer(assetData));
        const head = f.commit(root);
        if (nested) f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", root, "sub");
        const baseCommit = nested ? f.commit(source) : head;
        const checkout = nested ? join(source, "sub") : source;
        const assertInert = await f.hostile(checkout);
        f.git(
          checkout,
          "config",
          "--global",
          "filter.Secret.Driver.clean",
          f.git(checkout, "config", "--get", "filter.marker.clean"),
        );
        if (nested) {
          f.git(
            checkout,
            "config",
            "filter.lfs.clean",
            f.git(checkout, "config", "--get", "filter.marker.clean"),
          );
          await f.file(checkout, "asset", assetData);
        }
        await f.file(checkout, "secret", "decrypted fixture bytes\n");
        const pin = await run(pinGitWorktree(f.host, source));
        expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([nested ? "sub" : "secret"]);
        await run(
          Effect.scoped(
            Effect.gen(function* () {
              const result = yield* Effect.result(
                createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 }),
              );
              expect(result).toMatchObject({
                _tag: "Failure",
                failure: {
                  reason: "unrepresentable",
                  paths: [nested ? "sub/secret" : "secret"],
                  message: expect.stringMatching(/external Git filter.*commit.*with Git/iu),
                },
              });
              expect(
                (yield* Effect.promise(() => readdir(f.stage))).every((name) => !name.includes("git-patch")),
              ).toBe(true);
            }),
          ),
        );
        await f.file(checkout, "secret", "ciphertext\n");
        if (nested) {
          expect((await run(inspectGitWorktree(f.host, pin))).submodules).toEqual([
            { path: "sub", state: "clean" },
          ]);
        } else {
          f.git(source, "config", "filter.secret.driver.clean", "");
          f.git(
            source,
            "config",
            "filter.secret.driver.smudge",
            f.git(source, "config", "--get", "filter.marker.smudge"),
          );
          await f.file(source, "raw", "raw edit\n");
          const patch = await run(
            Effect.scoped(
              Effect.flatMap(createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 }), ({ path }) =>
                Effect.promise(() => readFile(path, "utf8")),
              ),
            ),
          );
          expect(patch).toContain("+raw edit");
        }
        await assertInert();
      }),
  );

  test("checks out raw LFS pointers without running a driver", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      const pointer = lfsPointer("asset data");
      await f.file(source, ".gitattributes", "asset filter=lfs -text\n");
      await f.file(source, "asset", pointer);
      const commit = f.commit(source);
      const assertInert = await f.hostile(source);
      f.git(source, "config", "filter.lfs.clean", f.git(source, "config", "--get", "filter.marker.clean"));
      f.git(source, "config", "filter.lfs.smudge", f.git(source, "config", "--get", "filter.marker.smudge"));
      const pin = await run(pinGitWorktree(f.host, source));
      const path = join(f.root, "linked");
      const linked = await run(
        createWorkspaceRepository({
          host: f.host,
          source: pin,
          path,
          branch: "linked",
          commit,
          token: "lfs",
        }),
      );
      expect(await readFile(join(path, "asset"), "utf8")).toBe(pointer);
      expect((await run(inspectGitWorktree(f.host, linked))).changed).toEqual([]);
      await assertInert();
    }));

  test("rejects a patch when the effective checkout settings change during export", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "before\n");
      await f.file(source, "ignore-list", "extra\n");
      const base = f.commit(source);
      await f.file(source, "file", "after\n");
      await f.file(source, "extra", "untracked at snapshot time\n");
      const pin = await run(pinGitWorktree(f.host, source));
      const runner = f.host.runner;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          streamWithExit: (request: Parameters<typeof runner.streamWithExit>[0]) =>
            runner
              .streamWithExit(request)
              .pipe(
                Stream.tap((event) =>
                  "exitCode" in event && request.args.includes("diff-tree")
                    ? Effect.sync(() => f.git(source, "config", "core.excludesFile", "ignore-list"))
                    : Effect.void,
                ),
              ),
        },
      };

      await expect(
        run(Effect.scoped(createGitPatch(host, pin, { baseCommit: base, maxBytes: 4096 }))),
      ).rejects.toMatchObject({ reason: "unstable" });
    }));

  test("rebuilds a split index and does not trust assume-unchanged or skip-worktree on present files", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      for (const path of ["assumed", "present", "absent"]) await f.file(source, path, "base\n");
      const commit = f.commit(source);
      f.git(source, "update-index", "--split-index");
      f.git(source, "update-index", "--assume-unchanged", "assumed");
      f.git(source, "update-index", "--skip-worktree", "present", "absent");
      await f.file(source, "assumed", "edited\n");
      await f.file(source, "present", "edited\n");
      await rm(join(source, "absent"));
      const assertInert = await f.hostile(source);
      const pin = await run(pinGitWorktree(f.host, source));

      const status = await run(inspectGitWorktree(f.host, pin));
      expect(status.changed).toEqual(["assumed", "present"]);
      const text = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit: commit, maxBytes: 4096 });
            return yield* Effect.promise(() => readFile(patch.path, "utf8"));
          }),
        ),
      );
      expect(text.match(/^diff --git .+$/gm)).toEqual([
        "diff --git a/assumed b/assumed",
        "diff --git a/present b/present",
      ]);
      await assertInert();
    }));

  test.skipIf(process.platform !== "linux")(
    "ignores forged Linux index stat data and a fsmonitor-valid cache entry",
    () =>
      withGitFixture(async (f) => {
        const repo = await f.init("source");
        const file = await f.file(repo, "file", "before\n");
        f.commit(repo);
        const script = await f.file(f.root, "monitor", "#!/bin/sh\nprintf 'token\\000'\n");
        await chmod(script, 0o755);
        f.git(repo, "-c", `core.fsmonitor=${script}`, "update-index", "--fsmonitor");
        f.git(repo, "-c", `core.fsmonitor=${script}`, "update-index", "--fsmonitor-valid", "file");
        await writeFile(file, "edited\n");
        const stats = await stat(file, { bigint: true });
        const index = join(repo, ".git", "index");
        const bytes = await readFile(index);
        const entries = [
          stats.ctimeNs / 1_000_000_000n,
          stats.ctimeNs % 1_000_000_000n,
          stats.mtimeNs / 1_000_000_000n,
          stats.mtimeNs % 1_000_000_000n,
          stats.dev,
          stats.ino,
          stats.mode,
          stats.uid,
          stats.gid,
          stats.size,
        ];
        for (const [at, value] of entries.entries())
          bytes.writeUInt32BE(Number(value & 0xffffffffn), 12 + 4 * at);
        const content = bytes.subarray(0, -20);
        await writeFile(
          index,
          Buffer.concat([content, new Bun.CryptoHasher("sha1").update(content).digest()]),
        );
        await utimes(
          index,
          Number(stats.mtimeNs / 1_000_000_000n + 5n),
          Number(stats.mtimeNs / 1_000_000_000n + 5n),
        );
        expect(f.git(repo, "-c", `core.fsmonitor=${script}`, "diff-files", "--name-only")).toBe("");
        const assertInert = await f.hostile(repo);
        const pin = await run(pinGitWorktree(f.host, repo));

        expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["file"]);
        await assertInert();
      }),
  );

  test("refuses a staged version distinct from both HEAD and disk", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "base\n");
      const base = f.commit(repo);
      await f.file(repo, "file", "staged\n");
      f.git(repo, "add", "file");
      await f.file(repo, "file", "disk\n");
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));

      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 4096 }))),
      ).rejects.toMatchObject({
        reason: "unrepresentable",
        paths: ["file"],
      });
      await assertInert();
    }));

  test("recreates the staged tree when a gitlink is replaced by tracked directory contents", () =>
    withGitFixture(async (f) => {
      const leaf = await f.init("leaf");
      await f.file(leaf, "file", "leaf\n");
      f.commit(leaf);
      const source = await f.init("source");
      const sub = "café";
      f.git(source, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, sub);
      const baseCommit = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      f.git(source, "submodule", "deinit", "-f", "--", sub);
      f.git(source, "rm", "--cached", "-q", "--", sub);
      const tracked = `${sub}/nested/file`;
      await f.file(source, tracked, "replacement bytes\n");
      f.git(source, "add", "--", tracked);
      const stagedTree = f.git(source, "write-tree");
      const pin = await run(pinGitWorktree(f.host, source));

      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
            yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "write-tree")).toBe(stagedTree);
    }));

  test.each(process.platform === "win32" ? ["file", "filtered file"] : ["file", "filtered file", "link"])(
    "refuses a tracked %s replaced by a Git repository",
    (kind) =>
      withGitFixture(async (f) => {
        const filtered = kind === "filtered file";
        const source = await f.init("source");
        if (filtered) await f.file(source, ".gitattributes", "replaced filter=marker\n");
        const replaced = join(source, "replaced");
        if (kind === "link") await symlink("elsewhere", replaced);
        else await writeFile(replaced, "base\n");
        const baseCommit = f.commit(source);
        await rm(replaced);
        const nested = await f.init("source/replaced");
        await f.file(nested, "file", "nested bytes\n");
        f.commit(nested);
        const assertInert = filtered ? await f.hostile(source) : undefined;
        const pin = await run(pinGitWorktree(f.host, source));

        await expect(
          run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 4096 }))),
        ).rejects.toMatchObject({
          reason: "unrepresentable",
          paths: ["replaced"],
          message: expect.stringMatching(/move.*repositor|repositor.*move/iu),
        });
        await assertInert?.();
      }),
  );

  test("exports intent-to-add contents and tracked deletions, without adding replacement-directory files", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "replaced", "base\n");
      const base = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      await rm(join(source, "replaced"));
      await f.file(source, "replaced/untracked", "not included\n");
      await f.file(source, "intent", "will travel\n");
      f.git(source, "add", "-N", "intent");
      const assertInert = await f.hostile(source);
      const pin = await run(pinGitWorktree(f.host, source));

      const omitted = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 4096 });
            yield* Effect.sync(() => f.git(target, "apply", "--index", "--binary", patch.path));
            return patch.omitted;
          }),
        ),
      );
      expect(omitted).toEqual([{ kind: "untracked", path: "replaced" }]);
      expect(await readFile(join(target, "intent"), "utf8")).toBe("will travel\n");
      await expect(stat(join(target, "replaced"))).rejects.toMatchObject({ code: "ENOENT" });
      await assertInert();
    }));

  test("names conflicted paths instead of exporting one side", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "file", "base\n");
      const base = f.commit(repo);
      f.git(repo, "checkout", "-qb", "other");
      await f.file(repo, "file", "other\n");
      f.commit(repo);
      f.git(repo, "checkout", "-q", "main");
      await f.file(repo, "file", "ours\n");
      f.commit(repo);
      const merge = Bun.spawnSync(["git", "merge", "other"], {
        cwd: repo,
        env: {
          ...f.host.environment,
          GIT_AUTHOR_NAME: "Fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.test",
          GIT_COMMITTER_NAME: "Fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.test",
        },
      });
      expect(merge.exitCode).toBe(1);
      const assertInert = await f.hostile(repo);
      const pin = await run(pinGitWorktree(f.host, repo));

      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["file"]);
      await expect(
        run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 4096 }))),
      ).rejects.toMatchObject({
        reason: "unrepresentable",
        paths: ["file"],
      });
      await assertInert();
    }));

  test.skipIf(process.platform === "win32")(
    "round-trips quoted names, binary bytes, POSIX modes and symlinks",
    () =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        const name = 'quoted "line\nbreak';
        await f.file(source, name, "original\n");
        await f.file(source, "binary", new Uint8Array([0, 255, 10, 3]));
        await symlink(name, join(source, "link"));
        const base = f.commit(source);
        const target = join(f.root, "target");
        f.git(f.root, "clone", "-q", "--no-local", source, target);
        await f.file(source, name, "modified\n");
        await chmod(join(source, name), 0o755);
        await f.file(source, "binary", new Uint8Array([0, 128, 10, 7]));
        await rm(join(source, "link"));
        await symlink("binary", join(source, "link"));
        const assertInert = await f.hostile(source);
        const pin = await run(pinGitWorktree(f.host, source));

        await run(
          Effect.scoped(
            Effect.gen(function* () {
              const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 });
              yield* Effect.sync(() => f.git(target, "apply", "--index", "--binary", patch.path));
            }),
          ),
        );
        expect(await readFile(join(target, name), "utf8")).toBe("modified\n");
        expect((await stat(join(target, name))).mode & 0o111).toBe(0o111);
        expect(await readFile(join(target, "binary"))).toEqual(Buffer.from([0, 128, 10, 7]));
        expect(await readlink(join(target, "link"))).toBe("binary");
        await assertInert();
      }),
  );

  test.skipIf(process.platform !== "linux")(
    "quotes non-UTF-8 paths without conflating them or losing patch bytes",
    () =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        const raw = (root: string, prefix: string, byte: number) =>
          Buffer.concat([Buffer.from(`${root}/${prefix}-`), Buffer.from([byte])]);
        await f.file(source, ".gitignore", "ignored-*\n");
        for (const byte of [0xfe, 0xff]) await writeFile(raw(source, "file", byte), "original\n");
        const base = f.commit(source);
        const target = join(f.root, "target");
        f.git(f.root, "clone", "-q", "--no-local", source, target);
        for (const byte of [0xfe, 0xff]) {
          await writeFile(raw(source, "file", byte), "modified\n");
          await writeFile(raw(source, "loose", byte), "untracked\n");
          await writeFile(raw(source, "ignored", byte), "ignored\n");
        }
        await f.file(source, '"quoted', "untracked\n");
        const pin = await run(pinGitWorktree(f.host, source));
        expect(await run(inspectGitWorktree(f.host, pin))).toMatchObject({
          changed: ['"file-\\376"', '"file-\\377"'],
          untracked: ['"\\"quoted"', '"loose-\\376"', '"loose-\\377"'],
          ignored: ['"ignored-\\376"', '"ignored-\\377"'],
        });
        f.git(source, "add", "-u");
        await writeFile(raw(source, "file", 0xff), "not staged\n");
        await expect(
          run(Effect.scoped(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 }))),
        ).rejects.toMatchObject({ reason: "unrepresentable", paths: ['"file-\\377"'] });
        await writeFile(raw(source, "file", 0xff), "modified\n");
        const assertInert = await f.hostile(source);

        await run(
          Effect.scoped(
            Effect.gen(function* () {
              const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 8192 });
              expect(patch.omitted).toEqual([
                { kind: "untracked", path: '"\\"quoted"' },
                { kind: "untracked", path: '"loose-\\376"' },
                { kind: "untracked", path: '"loose-\\377"' },
                { kind: "ignored", path: '"ignored-\\376"' },
                { kind: "ignored", path: '"ignored-\\377"' },
              ]);
              yield* Effect.sync(() => f.git(target, "apply", "--index", "--binary", patch.path));
            }),
          ),
        );
        for (const byte of [0xfe, 0xff])
          expect(await readFile(raw(target, "file", byte), "utf8")).toBe("modified\n");
        await assertInert();
      }),
  );

  test("honors repository info attributes for bytes but never their named driver", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      f.git(source, "config", "core.autocrlf", "false");
      await f.file(source, ".git/info/attributes", "file text eol=crlf filter=marker diff=marker\n");
      await f.file(source, "file", "line\r\n");
      const base = f.commit(source);
      const assertInert = await f.hostile(source);
      const pin = await run(pinGitWorktree(f.host, source));

      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);
      const bytes = await run(
        Effect.scoped(
          Effect.map(createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 0 }), (patch) => patch.bytes),
        ),
      );
      expect(bytes).toBe(0);
      await assertInert();
    }));

  test.skipIf(process.platform === "win32")(
    "keeps tracked modes and emulated symlinks when fileMode and symlinks are false",
    () =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        f.git(source, "config", "core.fileMode", "true");
        f.git(source, "config", "core.symlinks", "true");
        const file = await f.file(source, "file", "before\n");
        const link = join(source, "link");
        await symlink("file", link);
        const baseCommit = f.commit(source);
        const target = join(f.root, "target");
        f.git(f.root, "clone", "-q", "--no-local", source, target);
        f.git(source, "config", "core.fileMode", "false");
        f.git(source, "config", "core.symlinks", "false");
        await chmod(file, 0o755);
        await rm(link);
        await writeFile(link, "file");
        const pin = await run(pinGitWorktree(f.host, source));
        expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);

        await writeFile(file, "after\n");
        expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["file"]);
        await run(
          Effect.scoped(
            Effect.gen(function* () {
              const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
              yield* Effect.sync(() => f.git(target, "apply", "--cached", "--binary", patch.path));
            }),
          ),
        );
        expect(f.git(target, "show", ":file")).toBe("after");
        expect(f.git(target, "ls-files", "--stage", "file")).toMatch(/^100644 /u);
        expect(f.git(target, "ls-files", "--stage", "link")).toMatch(/^120000 /u);
        expect(f.git(target, "show", ":link")).toBe("file");
      }),
  );

  test("inspects and exports UTF-16LE worktree text through its UTF-8 Git blob", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, ".gitattributes", "file text eol=lf working-tree-encoding=UTF-16LE\n");
      const file = await f.file(source, "file", Buffer.from("café\n", "utf16le"));
      const baseCommit = f.commit(source);
      const target = join(f.root, "target");
      f.git(f.root, "clone", "-q", "--no-local", source, target);
      const pin = await run(pinGitWorktree(f.host, source));
      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual([]);

      await writeFile(file, Buffer.from("thé\n", "utf16le"));
      expect((await run(inspectGitWorktree(f.host, pin))).changed).toEqual(["file"]);
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
            yield* Effect.sync(() => f.git(target, "apply", "--index", "--binary", patch.path));
          }),
        ),
      );
      expect(f.git(target, "show", ":file")).toBe("thé");
      expect(await readFile(join(target, "file"))).toEqual(Buffer.from("thé\n", "utf16le"));
    }));
});
