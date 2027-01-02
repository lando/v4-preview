import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { access, link, rename } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { inspectGitWorktree } from "../src/worktree-inspection.ts";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

describe.skipIf(Bun.which("git") === null)("inert checkout file identity", () => {
  test("reports repositories at and below omitted directories without treating submodules as omitted", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, ".gitignore", "ignored/\n");
      await f.file(repo, "file", "root\n");
      f.commit(repo);
      const leaf = await f.init("leaf");
      await f.file(leaf, "file", "history\n");
      f.commit(leaf);
      f.git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "sub");
      f.commit(repo);

      f.git(repo, "clone", "-q", "--no-local", leaf, "ignored");
      await f.file(repo, "loose/marker", "untracked\n");
      f.git(leaf, "worktree", "add", "-q", "--detach", join(repo, "loose/café"));
      await f.file(repo, "ignored/data/nested", "not a repository\n");
      f.git(repo, "init", "-q", "--bare", "ignored/lib.git");
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));
      const state = await Effect.runPromise(inspectGitWorktree(f.host, pin));
      expect(state).toMatchObject({
        untracked: ["loose"],
        ignored: ["ignored"],
        submodules: [{ path: "sub", state: "clean" }],
        nestedRepositories: ["ignored", "ignored/lib.git", "loose/café"],
      });
    }));

  test("reports a repository inside a folder with tracked files", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "vendor/module/README", "tracked\n");
      await f.file(repo, "vendor/plain/README", "tracked\n");
      const baseCommit = f.commit(repo);
      const module = join(repo, "vendor/module");
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));
      const before = await Effect.runPromise(inspectGitWorktree(f.host, pin));
      f.git(module, "init", "-q");
      f.commit(module, "only copy");

      const state = await Effect.runPromise(inspectGitWorktree(f.host, pin));
      expect(before.nestedRepositories).toEqual([]);
      expect(state).toMatchObject({
        changed: [],
        untracked: ["vendor/module/.git"],
        ignored: [],
        nestedRepositories: ["vendor/module"],
      });
      const patch = createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 });
      expect((await Effect.runPromise(Effect.scoped(patch))).omitted).toEqual([
        { kind: "untracked", path: "vendor/module/.git" },
      ]);
      expect(state.identity).not.toBe(before.identity);
      expect((await Effect.runPromise(inspectGitWorktree(f.host, pin))).identity).toBe(state.identity);
      f.git(module, "branch", "only-here");
      expect((await Effect.runPromise(inspectGitWorktree(f.host, pin))).identity).not.toBe(state.identity);
    }));

  test("reports an edited tracked managed override as tracked only", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      const path = ".lando.local.yml";
      await f.file(repo, path, "managed\n");
      f.commit(repo);
      await f.file(repo, path, "changed\n");
      const unchanged = [{ path, sha256: new Bun.CryptoHasher("sha256").update("managed\n").digest("hex") }];
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));

      const state = await Effect.runPromise(inspectGitWorktree(f.host, pin, { unchanged }));
      expect(state.changed).toEqual([path]);
      expect(state.untracked).toEqual([]);
    }));

  test("omits an ignored child but not a clean tracked file with a stale managed receipt", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      const path = "config/café.yml";
      const ignored = "config/local.yml";
      await f.file(repo, ".gitignore", `${ignored}\n`);
      await f.file(repo, path, "tracked\n");
      const baseCommit = f.commit(repo);
      await f.file(repo, ignored, "ignored\n");
      const unchanged = [{ path, sha256: new Bun.CryptoHasher("sha256").update("managed\n").digest("hex") }];
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));
      const state = await Effect.runPromise(inspectGitWorktree(f.host, pin, { unchanged }));
      const patch = await Effect.runPromise(
        Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192, unchanged })),
      );

      expect({
        changed: state.changed,
        untracked: state.untracked,
        ignored: state.ignored,
        bytes: patch.bytes,
        omitted: patch.omitted,
      }).toEqual({
        changed: [],
        untracked: [],
        ignored: [ignored],
        bytes: 0,
        omitted: [{ kind: "ignored", path: ignored }],
      });
    }));

  test.each(["file", "directory"])(
    "reports an ignored managed override replaced by a %s as untracked",
    (kind) =>
      withGitFixture(async (f) => {
        const repo = await f.init("source");
        const path = ".lando.local.yml";
        await f.file(repo, ".gitignore", `${path}\n`);
        f.commit(repo);
        const unchanged = [
          { path, sha256: new Bun.CryptoHasher("sha256").update("managed\n").digest("hex") },
        ];
        if (kind === "file") await f.file(repo, path, "changed\n");
        else await f.file(repo, `${path}/data`, "changed\n");
        const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));

        const state = await Effect.runPromise(inspectGitWorktree(f.host, pin, { unchanged }));
        expect(state.untracked).toEqual([path]);
        expect(state.ignored).toEqual([]);
      }),
  );

  test("includes files deep in a large ignored directory", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, ".gitignore", "ignored/\n");
      f.commit(repo);
      for (let folder = 0; folder < 12; folder += 1) {
        const prefix = `ignored/${folder}/nested/packages/local/metadata`;
        await Promise.all(
          Array.from({ length: 32 }, (_, file) => f.file(repo, `${prefix}/file-${file}.txt`, "initial\n")),
        );
      }
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));
      const inspect = () => Effect.runPromise(inspectGitWorktree(f.host, pin));
      const before = await inspect();
      await f.file(repo, "ignored/11/nested/packages/local/metadata/file-31.txt", "updated record\n");
      const after = await inspect();
      expect(before.ignored).toEqual(["ignored"]);
      expect(after.ignored).toEqual(["ignored"]);
      expect(after.identity).not.toBe(before.identity);
    }));

  test.skipIf(process.platform !== "linux").for([
    ["the same parent", "lower", "Lower"],
    ["case-only distinct parents", "Config/defaults.yml", "config/defaults.yml"],
  ] as const)("refuses a case-hidden hardlink in %s", ([parent, tracked, hidden], { skip }) =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      const original = await f.file(repo, tracked, "tracked\n");
      const alias = join(repo, hidden);
      const insensitive = await access(alias).then(
        () => true,
        (cause: unknown) => {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
          throw cause;
        },
      );
      skip(insensitive, "The fixture disk is case-insensitive.");
      // A tracked sibling makes strict status list the file rather than the whole directory.
      if (parent === "case-only distinct parents") await f.file(repo, "config/other.yml", "sibling\n");
      const baseCommit = f.commit(repo);
      await link(original, alias);
      f.git(repo, "config", "core.ignoreCase", "true");
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));

      await expect(Effect.runPromise(inspectGitWorktree(f.host, pin))).rejects.toMatchObject({
        reason: "unrepresentable",
        paths: [hidden],
      });
      await expect(
        Effect.runPromise(Effect.scoped(createGitPatch(f.host, pin, { baseCommit, maxBytes: 8192 }))),
      ).rejects.toMatchObject({ reason: "unrepresentable", paths: [hidden] });
    }),
  );

  test("recognizes a case-only file or directory rename when both spellings address one inode", () =>
    withGitFixture(async (f) => {
      const repo = await f.init("source");
      await f.file(repo, "README.md", "readme\n");
      await f.file(repo, "Config/defaults.yml", "default: true\n");
      f.commit(repo);
      const insensitive = await access(join(repo, "readme.md")).then(
        () => true,
        () => false,
      );
      await rename(join(repo, "README.md"), join(repo, "intermediate"));
      await rename(join(repo, "intermediate"), join(repo, "Readme.md"));
      await rename(join(repo, "Config"), join(repo, "intermediate"));
      await rename(join(repo, "intermediate"), join(repo, "config"));
      const pin = await Effect.runPromise(pinGitWorktree(f.host, repo));
      const state = await Effect.runPromise(inspectGitWorktree(f.host, pin));
      if (insensitive) {
        expect(state.changed).toEqual([]);
        expect(state.untracked).toEqual([]);
      } else {
        expect(state.changed).toEqual(["Config/defaults.yml", "README.md"]);
        expect(state.untracked).toEqual(["Readme.md", "config"]);
      }
    }));
});
