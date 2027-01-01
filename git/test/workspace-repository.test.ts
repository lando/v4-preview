import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  access,
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, sep } from "node:path";
import {
  createWorkspaceRepository,
  discardUnfinishedWorkspace,
  findWorkspaceRepository,
  inspectWorkspaceFolder,
  requireCompleteHistory,
} from "@lando/git/workspace-repository";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { Effect } from "effect";
import { hiddenFolderPath } from "../src/placement.ts";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const git = Bun.which("git");
const version = git === null ? "" : Bun.spawnSync([git, "--version"]).stdout.toString();
const [, major, minor] = /^git version (\d+)\.(\d+)\./u.exec(version) ?? [];
const hasReftable = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 45);
const hasRefetch = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 36);
const token = "7d1b2e60-creation";

type Fixture = Parameters<Parameters<typeof withGitFixture>[0]>[0];

const create = async (
  f: Fixture,
  source: string,
  options: {
    readonly commit: string;
    readonly path?: string;
    readonly branch?: string;
    readonly host?: Fixture["host"];
    readonly signal?: AbortSignal;
    readonly exclude?: readonly string[];
    readonly prepare?: (folder: string) => Effect.Effect<void, unknown, never>;
  },
) => {
  const { signal, host = f.host, path = join(f.root, "spaces", "fix-cart"), branch = "fix-cart" } = options;
  await mkdir(join(f.root, "spaces"), { recursive: true });
  const pin = await run(pinGitWorktree(f.host, source));
  return run(
    createWorkspaceRepository({
      host,
      source: pin,
      path,
      branch,
      commit: options.commit,
      token,
      ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
      ...(options.prepare === undefined ? {} : { prepare: options.prepare }),
    }),
    signal === undefined ? {} : { signal },
  );
};

/** Git as a container runs it: only the workspace folder, and none of the person's own Git config. */
const inContainer = async (f: Fixture, workspace: string, ...args: readonly string[]) => {
  const home = join(f.root, "container-home");
  await mkdir(home, { recursive: true });
  const { PATH, SystemRoot } = f.host.environment;
  const result = Bun.spawnSync(["git", ...args], {
    cwd: workspace,
    env: {
      PATH,
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      ...(SystemRoot === undefined ? {} : { SystemRoot }),
    },
  });
  if (!result.success) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trimEnd();
};

const refsOf = async (f: Fixture, workspace: string) =>
  (await inContainer(f, workspace, "for-each-ref", "--format=%(refname)")).split("\n");

describe.skipIf(git === null)("workspace repositories", () => {
  test("folder inspection checks the token without following replacement links", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "first");
      const pin = await create(f, source, { commit: f.commit(source) });
      const inspect = () => run(inspectWorkspaceFolder(pin, token));
      expect(await inspect()).toBe("present");
      const gitDir = join(pin.root, ".git");
      const marker = join(gitDir, "lando-workspace");
      await rm(marker);
      expect(await inspect()).toBe("unverified");
      await writeFile(marker, `${token}\n`);
      await rename(gitDir, join(f.root, "metadata"));
      await mkdir(gitDir);
      await writeFile(marker, `${token}\n`);
      expect(await inspect()).toBe("replaced");
      await rename(gitDir, join(f.root, "replacement"));
      await symlink(join(f.root, "metadata"), gitDir, "junction");
      expect(await inspect()).toBe("replaced");
      await rename(pin.root, join(f.root, "moved"));
      expect(await inspect()).toBe("missing");
      await symlink(join(f.root, "moved"), pin.root, "junction");
      expect(await inspect()).toBe("replaced");
    }));

  test.each(hasReftable ? ["sha1", "sha256", "reftable"] : ["sha1", "sha256"])(
    "outlives its %s project and runs nothing the project's Git config names",
    (format) =>
      withGitFixture(async (f) => {
        const source = await f.init("source", format === "sha256" ? "sha256" : "sha1");
        if (format === "reftable") f.git(source, "refs", "migrate", "--ref-format=reftable");
        await f.file(source, "file", "first\n");
        const first = f.commit(source);
        await f.file(source, ".gitattributes", "file filter=marker\n");
        await f.file(source, "folder/nested", "second\n");
        const commit = f.commit(source);
        const assertInert = await f.hostile(source);

        const pin = await create(f, source, { commit });

        await assertInert();
        await rename(source, join(f.root, "moved"));
        await rm(join(f.root, "moved"), { recursive: true });
        expect(pin.root).toBe(join(f.root, "spaces", "fix-cart"));
        expect(pin.commonDir).toBe(join(pin.root, ".git"));
        expect(await inContainer(f, pin.root, "log", "--format=%H")).toBe(`${commit}\n${first}`);
        expect(await inContainer(f, pin.root, "symbolic-ref", "HEAD")).toBe("refs/heads/fix-cart");
        expect(await inContainer(f, pin.root, "status", "--porcelain", "--ignored")).toBe("");
        expect(await inContainer(f, pin.root, "fsck", "--full", "--strict")).toBe("");
        expect(await readFile(join(pin.root, "folder", "nested"), "utf8")).toBe("second\n");
        expect(await readdir(join(f.root, "spaces"))).toEqual(["fix-cart"]);
        await writeFile(join(pin.root, "file"), "edited\n");
        await inContainer(f, pin.root, "-c", "user.name=a", "-c", "user.email=b", "commit", "-qam", "work");
        await assertInert();
      }),
  );

  test("leaves history the workspace does not need in the project", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      f.git(source, "switch", "-qc", "private");
      await f.file(source, "secret", "unrelated branch\n");
      const other = f.commit(source);
      f.git(source, "tag", "private-tag");
      f.git(source, "switch", "-q", "main");
      await f.file(source, "secret", "deleted by a reset\n");
      const deleted = f.commit(source);
      f.git(source, "reset", "-q", "--hard", commit);
      await f.file(source, "later", "committed after the workspace's start\n");
      const later = f.commit(source);

      const { root } = await create(f, source, { commit });

      expect(await refsOf(f, root)).toEqual(["refs/heads/fix-cart"]);
      const objects = await inContainer(
        f,
        root,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      );
      expect(objects.split("\n")).toHaveLength(3);
      for (const commit of [other, deleted, later]) expect(objects).not.toContain(commit);
    }));

  test("knows the project's remotes, base branches, tags and author, without credentials", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      f.git(source, "config", "--global", "user.name", 'Ada "A" \\ Lovelace');
      f.git(source, "config", "--global", "user.email", "ada@example.test");
      await f.file(source, "file", "base\n");
      const base = f.commit(source);
      f.git(source, "tag", "-m", "release", "v1");
      await f.file(source, "file", "newer\n");
      const newer = f.commit(source);
      f.git(source, "reset", "-q", "--hard", base);
      await f.file(source, "local", "local\n");
      const commit = f.commit(source);
      for (const [key, value] of [
        ["remote.origin.url", "https://ada:hunter2@git.example.test/shop.git?token=hunter2"],
        ["remote.origin.pushurl", "ssh://git:hunter2@git.example.test:2222/ada/shop.git"],
        ["remote.origin.fetch", "+refs/heads/trunk:refs/remotes/origin/trunk"],
        ["remote.origin.uploadpack", "program"],
        ["remote.team/fork.url", "git@git.example.test:team/shop.git"],
        ["remote.local.url", "../bare.git"],
        ["remote.home.url", "~ada/bare.git"],
        ["remote.plain.url", "remotes/bare.git"],
        ["remote.command.url", "ext::sh -c hunter2"],
        ["remote.helper.url", "persistent::https://ada:hunter2@git.example.test/shop.git"],
        ["remote.broken.url", "https://ada:hunter2@:git/shop.git"],
        ["remote.pushDefault", "team/fork"],
        ["branch.main.remote", "origin"],
        ["branch.main.merge", "refs/heads/trunk"],
        ["author.name", "Augusta"],
      ] as const)
        f.git(source, "config", key, value);
      f.git(
        source,
        "config",
        "--add",
        "remote.origin.pushurl",
        "https://hunter2@mirror.example.test/shop.git",
      );
      f.git(source, "update-ref", "refs/remotes/origin/trunk", newer);
      f.git(source, "update-ref", "refs/remotes/origin/topic", newer);
      f.git(source, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
      f.git(source, "update-ref", "refs/remotes/team/fork/main", base);
      f.git(source, "symbolic-ref", "refs/remotes/local/HEAD", "refs/remotes/local/gone");
      await chmod(await f.file(source, ".git/info/exclude", "scratch\n"), 0o600);

      const { root } = await create(f, source, { commit });

      const config = async (key: string) =>
        (await inContainer(f, root, "config", "--get-all", key)).split("\n");
      expect(await config("remote.origin.url")).toEqual(["https://git.example.test/shop.git"]);
      expect(await config("remote.origin.pushurl")).toEqual([
        "ssh://git@git.example.test:2222/ada/shop.git",
        "https://mirror.example.test/shop.git",
      ]);
      expect(await config("remote.team/fork.url")).toEqual(["git@git.example.test:team/shop.git"]);
      expect(await config("remote.local.url")).toEqual([join(f.root, "bare.git")]);
      expect(await config("remote.home.url")).toEqual(["~ada/bare.git"]);
      expect(await config("remote.helper.url")).toEqual(["persistent::https://git.example.test/shop.git"]);
      expect(await config("remote.plain.url")).toEqual([join(source, "remotes", "bare.git")]);
      expect(await inContainer(f, root, "remote")).toBe("helper\nhome\nlocal\norigin\nplain\nteam/fork");
      const text = await readFile(join(root, ".git", "config"), "utf8");
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("program");
      expect(await refsOf(f, root)).toEqual([
        "refs/heads/fix-cart",
        "refs/heads/main",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/trunk",
        "refs/remotes/team/fork/main",
        "refs/tags/v1",
      ]);
      expect(await inContainer(f, root, "rev-parse", "origin/HEAD")).toBe(newer);
      expect(
        await inContainer(f, root, "rev-list", "--left-right", "--count", "main...main@{upstream}"),
      ).toBe("1\t1");
      expect(await inContainer(f, root, "describe")).toStartWith("v1-1-g");
      expect(await config("remote.pushDefault")).toEqual(["team/fork"]);
      await f.file(root, "scratch", "ignored\n");
      expect(await inContainer(f, root, "status", "--porcelain")).toBe("");
      if (process.platform !== "win32")
        expect((await stat(join(root, ".git", "info", "exclude"))).mode & 0o777).toBe(0o600);
      await inContainer(f, root, "commit", "-q", "--allow-empty", "-m", "in a container");
      expect(await inContainer(f, root, "log", "-1", "--format=%an <%ae>, %cn")).toBe(
        'Augusta <ada@example.test>, Ada "A" \\ Lovelace',
      );
    }));

  test.each([
    { current: "fix", branch: "fix/cart" },
    { current: "fix/cart", branch: "fix" },
    { current: "Fix-Cart", branch: "fix-cart" },
    { current: "fix-cart", branch: "fix-cart" },
  ])("commits on $branch when the project is on $current", ({ current, branch }) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      f.git(source, "switch", "-qc", current);
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);

      const { root } = await create(f, source, { commit, branch });

      await inContainer(
        f,
        root,
        "-c",
        "user.name=a",
        "-c",
        "user.email=b",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      );
      expect(await inContainer(f, root, "rev-parse", "HEAD^")).toBe(commit);
      expect(await refsOf(f, root)).toEqual([`refs/heads/${branch}`]);
    }),
  );

  test.each([
    { branch: "main", mapped: "trunk" },
    { branch: "fix-cart", mapped: "renamed" },
  ])("keeps main's upstream, stored as origin/$mapped, in a workspace on $branch", ({ branch, mapped }) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      f.git(source, "remote", "add", "origin", "https://git.example.test/shop.git");
      f.git(source, "config", "remote.origin.fetch", `+refs/heads/trunk:refs/remotes/origin/${mapped}`);
      f.git(source, "update-ref", `refs/remotes/origin/${mapped}`, commit);
      f.git(source, "config", "branch.main.remote", "origin");
      f.git(source, "config", "branch.main.merge", "refs/heads/trunk");

      const { root } = await create(f, source, { commit, branch });

      expect(await inContainer(f, root, "rev-parse", "--symbolic-full-name", "main@{upstream}")).toBe(
        "refs/remotes/origin/trunk",
      );
    }),
  );

  test("adds no ref through an upstream name with a line break", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      f.git(source, "remote", "add", "origin", "https://git.example.test/shop.git");
      f.git(source, "update-ref", "refs/remotes/origin/main", commit);
      f.git(source, "config", "branch.main.remote", "origin");
      f.git(source, "config", "branch.main.merge", `refs/heads/main\n${commit} refs/heads/planted`);

      const { root } = await create(f, source, { commit });

      expect(await refsOf(f, root)).toEqual([
        "refs/heads/fix-cart",
        "refs/heads/main",
        "refs/remotes/origin/main",
      ]);
      expect(await inContainer(f, root, "for-each-ref", "--format=%(upstream)", "refs/heads/main")).toBe("");
    }));

  test("leaves out a branch stored below a deleted upstream's name", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      await f.file(source, "file", "someone else's\n");
      const other = f.commit(source);
      f.git(source, "reset", "-q", "--hard", commit);
      f.git(source, "remote", "add", "origin", "https://git.example.test/shop.git");
      f.git(source, "config", "branch.main.remote", "origin");
      f.git(source, "config", "branch.main.merge", "refs/heads/topic");
      f.git(source, "update-ref", "refs/remotes/origin/topic/other", other);

      const { root } = await create(f, source, { commit });

      expect(await refsOf(f, root)).toEqual(["refs/heads/fix-cart", "refs/heads/main"]);
    }));

  test("keeps the person's line-ending choice inside containers", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "one\ntwo\n");
      const commit = f.commit(source);
      f.git(source, "config", "--global", "core.autocrlf", "true");

      const { root } = await create(f, source, { commit });

      expect(await readFile(join(root, "file"), "utf8")).toBe("one\r\ntwo\r\n");
      expect(await inContainer(f, root, "status", "--porcelain")).toBe("");
      await writeFile(join(root, "file"), "one\r\nthree\r\n");
      expect(await inContainer(f, root, "diff", "--numstat")).toBe("1\t1\tfile");
    }));

  test("accepts files whose committed line endings do not match their attributes", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "crlf", "one\r\ntwo\r\n");
      await f.file(source, "mixed", "one\r\ntwo\n");
      f.commit(source);
      await f.file(source, ".gitattributes", "crlf text eol=lf\nmixed text eol=crlf\n");
      f.git(source, "add", ".gitattributes");
      f.git(source, "commit", "-qm", "attributes");
      const commit = f.git(source, "rev-parse", "HEAD");

      const { root } = await create(f, source, { commit });

      expect(await readFile(join(root, "crlf"), "utf8")).toBe("one\r\ntwo\r\n");
      expect(await readFile(join(root, "mixed"), "utf8")).toBe("one\r\ntwo\r\n");
    }));

  test("does not follow a link that replaces a copied file while it is read", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const exclude = await f.file(source, ".git/info/exclude", "scratch\n");
      const secret = await f.file(f.root, "secret", "private\n");
      const open = fs.open;
      const swapped = spyOn(fs, "open").mockImplementation(async (path, ...rest) => {
        if (path === exclude) {
          await rm(exclude);
          await symlink(secret, exclude);
        }
        return open(path, ...rest);
      });

      await expect(create(f, source, { commit }).finally(() => swapped.mockRestore())).rejects.toMatchObject({
        _tag: "GitRepositoryError",
      });

      expect(await readdir(join(f.root, "spaces"))).toEqual([]);
    }));

  test("does not let a project hand over another repository on this host", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const secret = await f.init("secret");
      await f.file(secret, "file", "private\n");
      const other = f.commit(secret);
      const objects = join(source, ".git", "objects");
      const alternates = join(objects, "info", "alternates");
      f.git(source, "remote", "add", "origin", "https://git.example.test/shop.git");
      await f.file(source, ".git/objects/info/alternates", `${join(secret, ".git", "objects")}\n`);
      f.git(source, "update-ref", "refs/remotes/origin/main", other);

      await expect(create(f, source, { commit })).rejects.toMatchObject({
        reason: "unsupported-layout",
        paths: [alternates],
        remediation: expect.stringContaining("git repack -a -d"),
      });
      await rm(alternates);
      const folder = join(objects, other.slice(0, 2));
      const outside = join(secret, ".git", "objects", other.slice(0, 2));
      if (process.platform !== "win32") {
        const object = join(folder, other.slice(2));
        await mkdir(folder, { recursive: true });
        await symlink(join(outside, other.slice(2)), object);
        await expect(create(f, source, { commit })).rejects.toMatchObject({
          reason: "git-redirected",
          paths: [object],
        });
      }
      await rm(folder, { recursive: true, force: true });
      await symlink(outside, folder, "junction");
      await expect(create(f, source, { commit })).rejects.toMatchObject({
        reason: "git-redirected",
        paths: [folder],
      });
    }));

  test("starts from a linked worktree, and refuses a folder inside either checkout", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      f.commit(source);
      const linked = join(f.root, "linked");
      f.git(source, "worktree", "add", "-q", "-b", "feature", linked);
      await f.file(linked, "file", "feature\n");
      const commit = f.commit(linked);

      for (const path of [
        join(source, "fix-cart"),
        join(linked, "fix-cart"),
        join(source, ".git", "fix-cart"),
        source,
      ])
        await expect(create(f, linked, { commit, path })).rejects.toMatchObject({
          reason: "path-conflict",
          paths: [path],
        });
      const { root } = await create(f, linked, { commit });

      expect(await refsOf(f, root)).toEqual(["refs/heads/feature", "refs/heads/fix-cart"]);
      expect(await readFile(join(root, "file"), "utf8")).toBe("feature\n");
      expect((await readdir(source)).sort()).toEqual([".git", "file"]);
    }));

  test("starts from a linked worktree whose repository moved behind a link, until the link moves on", () =>
    withGitFixture(async (f) => {
      const moved = await f.init("moved");
      await f.file(moved, "file", "base\n");
      const commit = f.commit(moved);
      const linked = join(f.root, "linked");
      f.git(moved, "worktree", "add", "-q", linked);
      const original = join(f.root, "original");
      await symlink(moved, original, "junction");
      const gitDir = join(original, ".git", "worktrees", "linked").split(sep).join("/");
      await writeFile(join(linked, ".git"), `gitdir: ${gitDir}\n`);
      const source = await run(pinGitWorktree(f.host, linked));
      const options = { host: f.host, source, branch: "fix-cart", commit, token };

      const { root } = await run(createWorkspaceRepository({ ...options, path: join(f.root, "first") }));
      expect(await readFile(join(root, "file"), "utf8")).toBe("base\n");

      const copy = join(f.root, "copy");
      await cp(moved, copy, { recursive: true });
      await rm(original);
      await symlink(copy, original, "junction");
      const second = join(f.root, "second");
      await expect(run(createWorkspaceRepository({ ...options, path: second }))).rejects.toMatchObject({
        reason: "git-redirected",
      });
      await expect(access(second)).rejects.toMatchObject({ code: "ENOENT" });
    }));

  test.each(["checkout", "project's own repository"])(
    "refuses a repository that a container could have planted in the %s",
    (place) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        const linked = join(f.root, "linked");
        f.git(source, "worktree", "add", "-q", linked);
        const copy = join(f.root, "copy");
        await cp(join(source, ".git"), copy, { recursive: true });
        const planted = join(place === "checkout" ? linked : join(source, ".git"), "planted");
        await rename(copy, planted);
        const gitDir = join(planted, "worktrees", "linked").split(sep).join("/");
        await writeFile(join(linked, ".git"), `gitdir: ${gitDir}\n`);
        expect(f.git(linked, "rev-parse", "HEAD")).toBe(commit);

        await expect(create(f, linked, { commit })).rejects.toMatchObject({ reason: "git-redirected" });
      }),
  );

  test("allows a folder beside a bare repository's worktrees", () =>
    withGitFixture(async (f) => {
      const origin = await f.init("origin");
      await f.file(origin, "file", "base\n");
      const commit = f.commit(origin);
      const project = join(f.root, "spaces");
      await mkdir(project);
      f.git(project, "clone", "-q", "--bare", origin, ".git");
      const main = join(project, "main");
      f.git(project, "worktree", "add", "-q", main, "main");

      const { root } = await create(f, main, { commit });

      expect(root).toBe(join(project, "fix-cart"));
      expect(await inContainer(f, root, "status", "--porcelain")).toBe("");
    }));

  for (const [kind, supported] of [
    ["shallow", true],
    ["partial", hasRefetch],
  ] as const)
    test.skipIf(!supported)(`refuses a ${kind} clone and says how to complete it`, () =>
      withGitFixture(async (f) => {
        const origin = await f.init("origin");
        f.git(origin, "config", "uploadpack.allowFilter", "true");
        for (const content of ["one\n", "two\n", "three\n"]) {
          await f.file(origin, "file", content);
          f.commit(origin);
        }
        f.git(
          f.root,
          "-c",
          "protocol.file.allow=always",
          "clone",
          "-q",
          kind === "shallow" ? "--depth=1" : "--filter=blob:none",
          `file://${origin.replaceAll("\\", "/")}`,
          "clone",
        );
        const clone = join(f.root, "clone");
        const commit = f.git(clone, "rev-parse", "HEAD");

        const refused = create(f, clone, { commit });

        await expect(refused).rejects.toMatchObject({
          reason: "incomplete-history",
          remediation: expect.stringContaining(
            kind === "shallow" ? "git fetch --unshallow" : "git fetch --refetch --no-filter",
          ),
        });
        expect(await readdir(join(f.root, "spaces"))).toEqual([]);
        f.git(clone, "fetch", "-q", ...(kind === "shallow" ? ["--unshallow"] : ["--refetch", "--no-filter"]));
        expect((await create(f, clone, { commit })).root).toBe(join(f.root, "spaces", "fix-cart"));
      }),
    );

  test("refuses an occupied folder, a missing commit and an unusable branch name without leaving anything", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const occupied = join(f.root, "occupied");
      await f.file(occupied, "mine", "keep\n");

      await expect(create(f, source, { commit, path: occupied })).rejects.toMatchObject({
        reason: "path-conflict",
        paths: [occupied],
      });
      await expect(create(f, source, { commit: "0".repeat(39).concat("1") })).rejects.toMatchObject({
        reason: "commit-missing",
      });
      for (const branch of ["-x", "a b", "refs/heads/x", "HEAD", "x.lock"])
        await expect(create(f, source, { commit, branch })).rejects.toMatchObject({ reason: "ref-conflict" });

      expect(await readdir(occupied)).toEqual(["mine"]);
      expect(await readdir(join(f.root, "spaces"))).toEqual([]);
    }));

  test("keeps a folder that appears at the path during creation", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const path = join(f.root, "spaces", "fix-cart");
      const { runner } = f.host;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) =>
            runner
              .run(request)
              .pipe(
                Effect.tap(() =>
                  request.args.includes("read-tree") ? Effect.promise(() => mkdir(path)) : Effect.void,
                ),
              ),
        },
      };

      await expect(create(f, source, { commit, host })).rejects.toMatchObject({ reason: "path-conflict" });

      expect(await readdir(join(f.root, "spaces"))).toEqual(["fix-cart"]);
      expect(await run(findWorkspaceRepository(f.host, { path, token }))).toEqual({ state: "foreign" });
    }));

  test("removes an unfinished workspace when creation is cancelled", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const control = new AbortController();
      const { runner } = f.host;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) =>
            runner.run(request).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (request.args.includes("read-tree")) control.abort();
                }),
              ),
            ),
        },
      };

      await expect(create(f, source, { commit, host, signal: control.signal })).rejects.toThrow();

      expect(control.signal.aborted).toBe(true);
      expect(await readdir(join(f.root, "spaces"))).toEqual([]);
    }));

  test.each(["resume", "discard"] as const)("recovers from a killed creation: %s", (recovery) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      const path = join(spaces, "fix-cart");
      await mkdir(spaces);
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "workspace-create-child.ts"),
          source,
          f.stage,
          f.home,
          path,
          commit,
          token,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
      );
      const reader = child.stdout.getReader();
      try {
        const { value } = await reader.read();
        expect(new TextDecoder().decode(value)).toBe("files written\n");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        await reader.cancel();
      }
      const leftovers = await readdir(spaces);
      if (process.platform === "win32") {
        expect(leftovers).toHaveLength(1);
        expect(leftovers[0]?.startsWith(".lando-")).toBe(true);
      } else {
        expect(leftovers).toEqual([]);
        expect((await readdir(f.stage)).some((name) => name.startsWith("git-session-"))).toBe(true);
      }
      expect(await run(findWorkspaceRepository(f.host, { path, token }))).toEqual({ state: "absent" });

      if (recovery === "discard") {
        await run(discardUnfinishedWorkspace({ path, token }));
        expect(await readdir(spaces)).toEqual([]);
        // The next Git operation sweeps the dead process's private folder.
        await run(pinGitWorktree(f.host, source));
        expect(await readdir(f.stage)).toEqual([]);
      } else {
        const pin = await create(f, source, { commit });
        expect(await readdir(spaces)).toEqual(["fix-cart"]);
        expect(await readdir(f.stage)).toEqual([]);
        expect(await run(findWorkspaceRepository(f.host, { path, token }))).toEqual({
          state: "created",
          pin,
        });
        expect(await run(findWorkspaceRepository(f.host, { path, token: "another-creation" }))).toEqual({
          state: "foreign",
        });
        await run(discardUnfinishedWorkspace({ path, token }));
        expect(await inContainer(f, path, "status", "--porcelain")).toBe("");
      }
    }),
  );

  test("removes an interrupted beside-destination build through discardUnfinishedWorkspace", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      const path = join(spaces, "fix-cart");
      await mkdir(spaces);
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "workspace-create-child.ts"),
          source,
          f.stage,
          f.home,
          path,
          commit,
          token,
          "fallback",
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
      );
      const reader = child.stdout.getReader();
      try {
        const { value } = await reader.read();
        expect(new TextDecoder().decode(value)).toBe("files written\n");
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        await reader.cancel();
      }
      const leftovers = await readdir(spaces);
      expect(leftovers).toHaveLength(1);
      expect(leftovers[0]?.startsWith(".lando-")).toBe(true);
      expect(await run(findWorkspaceRepository(f.host, { path, token }))).toEqual({ state: "absent" });

      await run(discardUnfinishedWorkspace({ path, token }));
      expect(await readdir(spaces)).toEqual([]);
      // The next Git operation sweeps the dead process's private session folder.
      await run(pinGitWorktree(f.host, source));
      expect(await readdir(f.stage)).toEqual([]);
    }));

  test("does nothing when the unfinished workspace's parent folder is missing", () =>
    withGitFixture(async (f) => {
      await expect(
        run(discardUnfinishedWorkspace({ path: join(f.root, "missing", "fix-cart"), token })),
      ).resolves.toBeUndefined();
    }));

  test("discards an unfinished workspace whose parent is reached through a link", () =>
    withGitFixture(async (f) => {
      const realParent = join(f.root, "real-spaces");
      const linkedParent = join(f.root, "linked-spaces");
      await mkdir(realParent);
      await symlink(realParent, linkedParent, process.platform === "win32" ? "junction" : "dir");
      const path = join(linkedParent, "fix-cart");
      const hidden = join(realParent, basename(hiddenFolderPath(path, token)));
      await mkdir(hidden);
      await writeFile(join(hidden, "leftover"), "killed\n");

      await run(discardUnfinishedWorkspace({ path, token }));

      expect(await readdir(realParent)).toEqual([]);
    }));

  test("leaves the published workspace when interrupted during its move into place", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      await mkdir(spaces);
      const path = join(spaces, "fix-cart");
      const control = new AbortController();
      let interrupted = false;
      const originalRename = fs.rename;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const result = await originalRename(from, to);
        if (!interrupted && basename(String(to)) === basename(path)) {
          interrupted = true;
          control.abort();
        }
        return result;
      });
      try {
        await expect(create(f, source, { commit, signal: control.signal })).rejects.toThrow();
      } finally {
        renameSpy.mockRestore();
      }

      expect(interrupted).toBe(true);
      expect(control.signal.aborted).toBe(true);
      expect(await inContainer(f, path, "status", "--porcelain")).toBe("");
      expect(await run(findWorkspaceRepository(f.host, { path, token }))).toMatchObject({
        state: "created",
      });
      await expect(create(f, source, { commit })).rejects.toMatchObject({ reason: "path-conflict" });
    }));

  test("leaves the published workspace when a check after its move fails", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      await mkdir(spaces);
      const path = join(spaces, "fix-cart");
      let moved = false;
      let failed = false;
      const originalRename = fs.rename;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const result = await originalRename(from, to);
        if (basename(String(to)) === basename(path)) moved = true;
        return result;
      });
      const originalLstat = fs.lstat;
      const lstatSpy = spyOn(fs, "lstat").mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
        if (moved && !failed && basename(String(args[0])) === basename(path)) {
          failed = true;
          return Promise.reject(Object.assign(new Error("simulated check failure"), { code: "EIO" }));
        }
        return originalLstat(...args);
      }) as typeof fs.lstat);
      try {
        await expect(create(f, source, { commit })).rejects.toMatchObject({ reason: "git-failed" });
      } finally {
        lstatSpy.mockRestore();
        renameSpy.mockRestore();
      }

      expect(failed).toBe(true);
      expect(await readdir(spaces)).toEqual(["fix-cart"]);
      expect(await inContainer(f, path, "status", "--porcelain")).toBe("");
      expect(await run(findWorkspaceRepository(f.host, { path, token }))).toMatchObject({
        state: "created",
      });
    }));

  test("removes the build folder when interrupted while it is created beside the destination", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      await mkdir(spaces);
      const control = new AbortController();
      let interrupted = false;
      const originalRename = fs.rename;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (basename(String(to)).startsWith(".lando-"))
          throw Object.assign(new Error("simulated cross-device probe"), { code: "EXDEV" });
        return originalRename(from, to);
      });
      const originalMkdir = fs.mkdir;
      const mkdirSpy = spyOn(fs, "mkdir").mockImplementation(((...args: Parameters<typeof fs.mkdir>) => {
        return (async () => {
          const result = await originalMkdir(...args);
          if (!interrupted && basename(String(args[0])).startsWith(".lando-")) {
            interrupted = true;
            control.abort();
          }
          return result;
        })();
      }) as typeof fs.mkdir);
      try {
        await expect(create(f, source, { commit, signal: control.signal })).rejects.toThrow();
      } finally {
        mkdirSpy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(interrupted).toBe(true);
      expect(control.signal.aborted).toBe(true);
      expect(await readdir(spaces)).toEqual([]);
      expect(await readdir(f.stage)).toEqual([]);
    }));

  test("refuses a disk that does not keep what Git wrote", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "folder/file", "base\n");
      const commit = f.commit(source);
      const { runner } = f.host;
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) =>
            runner
              .run(request)
              .pipe(
                Effect.tap(() =>
                  request.args.includes("read-tree")
                    ? Effect.promise(() =>
                        writeFile(join(request.env?.GIT_WORK_TREE ?? "", "folder", "file"), "lost\n"),
                      )
                    : Effect.void,
                ),
              ),
        },
      };

      await expect(create(f, source, { commit, host })).rejects.toMatchObject({
        reason: "disk-unsupported",
        paths: ["folder/file"],
      });
      expect(await readdir(join(f.root, "spaces"))).toEqual([]);
    }));

  test("refuses files the disk cannot tell apart, and names them", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      f.commit(source);
      const blob = f.git(source, "rev-parse", "HEAD:file");
      await f.file(f.root, "other", "different\n");
      const other = f.git(source, "hash-object", "-w", join(f.root, "other"));
      f.git(source, "update-index", "--add", "--cacheinfo", `100644,${blob},Readme`);
      f.git(source, "update-index", "--add", "--cacheinfo", `100644,${other},README`);
      f.git(source, "commit", "-qm", "names that differ only in case");
      const commit = f.git(source, "rev-parse", "HEAD");
      await f.file(f.root, "CaseProbe", "probe\n");
      const sensitive = await access(join(f.root, "caseprobe")).then(
        () => false,
        () => true,
      );

      const created = create(f, source, { commit });

      if (sensitive) expect(await readFile(join((await created).root, "README"), "utf8")).toBe("different\n");
      else {
        await expect(created).rejects.toMatchObject({
          reason: "disk-unsupported",
          paths: [expect.stringMatching(/^readme$/iu)],
        });
        expect(await readdir(join(f.root, "spaces"))).toEqual([]);
      }
    }));

  test("runs the prepare hook in the folder before it appears and excludes what it writes", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const path = join(f.root, "spaces", "fix-cart");
      let hookFolder: string | undefined;
      const { root } = await create(f, source, {
        commit,
        exclude: [".lando.local.yml"],
        prepare: (folder) =>
          Effect.promise(async () => {
            hookFolder = folder;
            await writeFile(join(folder, ".lando.local.yml"), "name: fix-cart\n");
          }),
      });

      expect(hookFolder).toBeDefined();
      expect(hookFolder).not.toBe(path);
      expect(await readFile(join(root, ".lando.local.yml"), "utf8")).toBe("name: fix-cart\n");
      if (process.platform !== "win32")
        expect((await stat(join(root, ".git", "info", "exclude"))).mode & 0o777).toBe(0o644);
      expect(await inContainer(f, root, "status", "--porcelain")).toBe("");
    }));

  test("leaves nothing behind when the prepare hook fails", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const path = join(f.root, "spaces", "fix-cart");
      const hookError = new Error("prepare refused");

      await expect(create(f, source, { commit, prepare: () => Effect.fail(hookError) })).rejects.toBe(
        hookError,
      );

      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readdir(join(f.root, "spaces"))).toEqual([]);
      expect(await readdir(f.stage)).toEqual([]);
    }));

  test.each([
    ["with a final newline", "project-ignored\n", 0o644],
    ["without a final newline", "project-ignored", 0o644],
    ["from a read-only file", "project-ignored\n", 0o444],
  ])("appends excluded patterns after the project's own lines %s", (_label, existing, mode) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const projectExclude = join(source, ".git", "info", "exclude");
      await writeFile(projectExclude, existing);
      await chmod(projectExclude, mode);

      const { root } = await create(f, source, { commit, exclude: ["hook-ignored", "tool-ignored"] });

      expect(await readFile(join(root, ".git", "info", "exclude"), "utf8")).toBe(
        "project-ignored\nhook-ignored\ntool-ignored\n",
      );
      await writeFile(join(root, "project-ignored"), "ignored\n");
      await writeFile(join(root, "hook-ignored"), "ignored\n");
      await writeFile(join(root, "tool-ignored"), "ignored\n");
      expect(await inContainer(f, root, "status", "--porcelain")).toBe("");
    }),
  );

  test("keeps the destination parent unchanged while the prepare hook holds the build open", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const spaces = join(f.root, "spaces");
      await mkdir(spaces);
      const path = join(spaces, "fix-cart");
      let during: readonly string[] = [];
      let buildFolder: string | undefined;
      const { root } = await create(f, source, {
        commit,
        prepare: (folder) =>
          Effect.promise(async () => {
            buildFolder = folder;
            during = await readdir(spaces);
          }),
      });

      expect(buildFolder).toBeDefined();
      expect(during).not.toContain(basename(path));
      if (process.platform === "win32") {
        // Windows cannot move an open folder, so the unfinished build sits beside the destination.
        expect(during).toEqual([basename(buildFolder ?? "")]);
        expect(basename(buildFolder ?? "").startsWith(".lando-")).toBe(true);
      } else expect(during).toEqual([]);
      expect(root).toBe(path);
      expect(await readdir(spaces)).toEqual(["fix-cart"]);
    }));

  test.skipIf(process.platform === "win32")(
    "hands the destination parent's group and setgid bit to the published workspace",
    () =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        const spaces = join(f.root, "spaces");
        await mkdir(spaces);
        const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
        if (otherGroup !== undefined) await fs.chown(spaces, -1, otherGroup);
        await chmod(spaces, 0o2775);

        const { root } = await create(f, source, { commit });

        const parent = await fs.stat(spaces, { bigint: true });
        const published = await fs.stat(root, { bigint: true });
        expect(Number(published.gid)).toBe(Number(parent.gid));
        // macOS hands on the group without the setgid bit.
        if (process.platform === "linux") expect(Number(published.mode & 0o2000n)).toBe(0o2000);
      }),
  );

  test.skipIf(process.platform === "win32")(
    "creates the published folder with mode 0755 under umask 002",
    () =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        await mkdir(join(f.root, "spaces"));
        const previous = process.umask(0o002);
        try {
          const { root } = await create(f, source, { commit });
          const info = await fs.stat(root, { bigint: true });
          expect(Number(info.mode & 0o7777n)).toBe(0o755);
        } finally {
          process.umask(previous);
        }
      }),
  );

  test("falls back beside the destination when the session folder is on another file system", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const path = join(f.root, "spaces", "fix-cart");
      let movedFrom: string | undefined;
      let probeAttempted = false;
      const originalRename = fs.rename;
      const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (basename(String(to)).startsWith(".lando-")) {
          probeAttempted = true;
          throw Object.assign(new Error("simulated cross-device probe"), { code: "EXDEV" });
        }
        const result = await originalRename(from, to);
        if (movedFrom === undefined && basename(String(to)) === basename(path)) movedFrom = String(from);
        return result;
      });
      try {
        const { root } = await create(f, source, { commit });
        expect(root).toBe(path);
      } finally {
        renameSpy.mockRestore();
      }

      if (process.platform !== "win32") expect(probeAttempted).toBe(true);
      expect(basename(movedFrom ?? "")).toMatch(/^\.lando-/u);
      expect(await readFile(join(path, "file"), "utf8")).toBe("base\n");
      expect(await inContainer(f, path, "status", "--porcelain")).toBe("");
      expect(await readdir(join(f.root, "spaces"))).toEqual(["fix-cart"]);
    }));

  test("refuses a shallow clone through its exported history check", () =>
    withGitFixture(async (f) => {
      const origin = await f.init("origin");
      for (const content of ["one\n", "two\n", "three\n"]) {
        await f.file(origin, "file", content);
        f.commit(origin);
      }
      f.git(
        f.root,
        "-c",
        "protocol.file.allow=always",
        "clone",
        "-q",
        "--depth=1",
        `file://${origin.replaceAll("\\", "/")}`,
        "clone",
      );
      const clone = join(f.root, "clone");
      const pin = await run(pinGitWorktree(f.host, clone));
      const check = () => run(requireCompleteHistory(f.host, pin));

      await expect(check()).rejects.toMatchObject({
        reason: "incomplete-history",
        message: "The project is a shallow clone, so it does not hold its whole history.",
        remediation: "Run `git fetch --unshallow` in the project, then retry.",
      });
      f.git(clone, "fetch", "-q", "--unshallow");
      await check();
    }));
});
