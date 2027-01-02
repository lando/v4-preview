import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGitBundle, quarantineGitBundle } from "@lando/git/bundle";
import { recentCommits } from "@lando/git/commits";
import { setWorkspaceRefs } from "@lando/git/ref-mutation";
import { createWorkspaceRepository } from "@lando/git/workspace-repository";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { Effect } from "effect";
import { withGitFixture } from "./inert-fixture.ts";

// Each case starts many Git processes, which is slow on Windows.
setDefaultTimeout(30_000);

const run = Effect.runPromise;
const maxBytes = 1024 * 1024;
type Fixture = Parameters<Parameters<typeof withGitFixture>[0]>[0];

const receive = Effect.fnUntraced(function* (
  f: Fixture,
  transfer: { readonly from: GitWorktreePin; readonly to: GitWorktreePin; readonly commit: string },
) {
  const { from, to, commit } = transfer;
  const have = yield* recentCommits(f.host, to, { include: [], limit: 64 });
  const sent = yield* createGitBundle(f.host, from, { commits: [commit], have, maxBytes });
  if (sent.transfer === "none") return undefined;
  return yield* quarantineGitBundle({
    host: f.host,
    pin: to,
    bundle: Bun.file(sent.path).stream(),
    commits: [commit],
    sha256: sent.sha256,
    maxBytes,
    maxExpandedBytes: maxBytes,
  });
});

describe.skipIf(Bun.which("git") === null)("moving commits between a workspace and its project", () => {
  test("brings a workspace's commits home, and keeps what a rewritten history replaced", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const base = f.commit(source);
      const project = await run(pinGitWorktree(f.host, source));
      const path = join(f.root, "fix-cart");
      const workspace = await run(
        createWorkspaceRepository({
          host: f.host,
          source: project,
          path,
          branch: "fix-cart",
          commit: base,
          token: "round-trip",
        }),
      );
      const ref = "refs/lando/workspaces/fix-cart-01jd8z4k";
      const fetch = (commit: string, expected?: string) =>
        run(
          Effect.scoped(
            Effect.gen(function* () {
              const received = yield* receive(f, { from: workspace, to: project, commit });
              if (received === undefined)
                yield* setWorkspaceRefs(f.host, project, [{ ref, commit, expected }]);
              else yield* received.import([{ ref, commit, expected }]);
              return received === undefined ? "present" : "transferred";
            }),
          ),
        );
      await writeFile(join(path, "file"), "first try\n");
      const first = f.commit(path);
      f.git(path, "reset", "-q", "--hard", base);
      await writeFile(join(path, "file"), "second try\n");
      const second = f.commit(path);
      const assertWorkspaceInert = await f.hostile(path);
      const assertProjectInert = await f.hostile(source);

      expect(await fetch(first)).toBe("transferred");
      expect(await fetch(second, first)).toBe("transferred");
      expect(await fetch(second, second)).toBe("present");
      expect(await fetch(base, second)).toBe("present");

      await assertWorkspaceInert();
      await assertProjectInert();
      expect(f.git(source, "log", "--walk-reflogs", "--format=%H", ref)).toBe(`${base}\n${second}\n${first}`);
      expect(f.git(source, "show", `${ref}@{1}:file`)).toBe("second try");
      expect(f.git(source, "rev-parse", "HEAD")).toBe(base);
      expect(await readFile(join(source, "file"), "utf8")).toBe("base\n");
    }));

  test("creates and fetches several workspaces at once while the person keeps committing", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const base = f.commit(source);
      const project = await run(pinGitWorktree(f.host, source));
      const spaces = join(f.root, "spaces");
      await mkdir(spaces);
      const names = ["one", "two", "three", "four"];
      const refs = names.map((name) => `refs/lando/workspaces/${name}`);

      const created = await Promise.all(
        names.map((name) =>
          run(
            createWorkspaceRepository({
              host: f.host,
              source: project,
              path: join(spaces, name),
              branch: name,
              commit: base,
              token: name,
            }),
          ),
        ),
      );
      const work = await Promise.all(
        created.map(async (from, at) => {
          await f.file(from.root, "file", `${at}\n`);
          return { from, to: project, commit: f.commit(from.root), ref: refs[at] ?? "" };
        }),
      );
      const fetch = ({ ref, ...transfer }: (typeof work)[number]) =>
        run(
          Effect.scoped(
            Effect.gen(function* () {
              const received = yield* receive(f, transfer);
              f.git(source, "commit", "-q", "--allow-empty", "-m", "mine");
              yield* received?.import([{ ref, commit: transfer.commit, expected: undefined }]) ??
                setWorkspaceRefs(f.host, project, [
                  {
                    ref,
                    commit: transfer.commit,
                    expected: undefined,
                  },
                ]);
            }),
          ),
        );
      await Promise.all([...work, ...work].map(fetch));

      expect(refs.map((ref) => f.git(source, "rev-parse", ref))).toEqual(work.map(({ commit }) => commit));
      expect(f.git(source, "rev-list", "--count", "HEAD")).toBe(String(1 + 2 * names.length));
      expect(f.git(source, "fsck", "--full", "--no-dangling")).toBe("");
    }));

  test("starts a workspace from a received commit without adding it to the project", () =>
    withGitFixture(async (f) => {
      const laptop = await f.init("laptop");
      await f.file(laptop, "file", "shared\n");
      const base = f.commit(laptop);
      const source = join(f.root, "builder");
      f.git(f.root, "clone", "-q", "--no-local", laptop, source);
      await f.file(laptop, "file", "only on the laptop\n");
      f.git(laptop, "tag", "unsent");
      const commit = f.commit(laptop);
      const project = await run(pinGitWorktree(f.host, source));
      const from = await run(pinGitWorktree(f.host, laptop));
      const objects = async () =>
        (await readdir(join(source, ".git", "objects"), { recursive: true })).sort();
      const before = await objects();

      const workspace = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const received = yield* receive(f, { from, to: project, commit });
            if (received === undefined) throw new Error("Expected a transfer");
            return yield* createWorkspaceRepository({
              host: f.host,
              source: project,
              received: received.objects,
              path: join(f.root, "fix-cart"),
              branch: "fix-cart",
              commit,
              token: "remote",
            });
          }),
        ),
      );

      expect(f.git(workspace.root, "log", "--format=%H")).toBe(`${commit}\n${base}`);
      expect(f.git(workspace.root, "fsck", "--full")).toBe("");
      expect(await readFile(join(workspace.root, "file"), "utf8")).toBe("only on the laptop\n");
      expect(await objects()).toEqual(before);
      expect(() => f.git(source, "cat-file", "-e", commit)).toThrow();
    }));
});
