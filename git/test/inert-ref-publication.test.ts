import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProcessExecError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { setWorkspaceRefs } from "../src/ref-mutation.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

const run = Effect.runPromise;

describe.skipIf(Bun.which("git") === null)("verified ref publication", () => {
  test.each(["publication", "undo"] as const)(
    "warns that a ref may have moved when the %s result is lost",
    (lost) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const commit = f.commit(source);
        const pin = await run(pinGitWorktree(f.host, source));
        const ref = "refs/lando/workspaces/received";
        let published = false;
        const runner = f.host.runner;
        const host = {
          ...f.host,
          runner: {
            ...runner,
            run: (request: Parameters<typeof runner.run>[0]) =>
              Effect.gen(function* () {
                const update = request.args.includes("update-ref");
                const undo = update && String(request.stdin).startsWith("delete");
                const result = undo ? undefined : yield* runner.run(request);
                if (update && !undo) published = true;
                if (lost === "publication" ? !update : !(undo || (published && !update)))
                  return result ?? (yield* runner.run(request));
                return yield* new ProcessExecError({
                  cmd: request.cmd,
                  message: "Lost the Git process result.",
                  remediation: "Retry.",
                });
              }),
          },
        };

        await expect(
          run(setWorkspaceRefs(host, pin, [{ ref, commit, expected: undefined }])),
        ).rejects.toMatchObject({
          reason: "git-failed",
          message: expect.stringMatching(/refs\/lando\/workspaces\/received.*may have been updated/iu),
        });
        expect(f.git(source, "rev-parse", ref)).toBe(commit);
      }),
  );

  test.each([
    { during: "lookup", winner: "same" },
    { during: "lookup", winner: "other" },
    { during: "update", winner: "same" },
    { during: "update", winner: "other" },
  ] as const)("a ref that moved to the $winner commit during the $during is never overwritten", (race) =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      const commits = { other: "", same: "" };
      for (const name of ["other", "same"] as const) {
        await f.file(source, "file", name);
        commits[name] = f.commit(source);
      }
      const pin = await run(pinGitWorktree(f.host, source));
      const ref = "refs/lando/workspaces/received";
      const runner = f.host.runner;
      let raced = false;
      const win = Effect.sync(() => {
        raced = true;
        f.git(source, "update-ref", ref, commits[race.winner]);
      });
      const host = {
        ...f.host,
        runner: {
          ...runner,
          run: (request: Parameters<typeof runner.run>[0]) => {
            const at = race.during === "lookup" ? "show-ref" : "update-ref";
            if (raced || !request.args.includes(at)) return runner.run(request);
            return race.during === "lookup"
              ? runner.run(request).pipe(Effect.tap(() => win))
              : win.pipe(Effect.andThen(runner.run(request)));
          },
        },
      };

      const publish = run(setWorkspaceRefs(host, pin, [{ ref, commit: commits.same, expected: undefined }]));
      if (race.winner === "same") await publish;
      else await expect(publish).rejects.toMatchObject({ reason: "ref-conflict" });

      expect(raced).toBe(true);
      expect(f.git(source, "rev-parse", ref)).toBe(commits[race.winner]);
    }),
  );

  test("moves a ref only from the value the caller read", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "first");
      const first = f.commit(source);
      await f.file(source, "file", "second");
      const second = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const ref = "refs/lando/workspaces/received";
      const publish = (commit: string, expected: string | undefined) =>
        run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected }]));

      await expect(publish(first, second)).rejects.toMatchObject({ reason: "ref-conflict" });
      expect(f.git(source, "for-each-ref", ref)).toBe("");
      await publish(first, undefined);
      await publish(second, first);
      await expect(publish(first, undefined)).rejects.toMatchObject({ reason: "ref-conflict" });
      expect(f.git(source, "rev-parse", ref)).toBe(second);
    }));

  test("names the lock file that a killed Git left behind", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const directory = join(source, ".git", "refs", "lando", "workspaces");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "received.lock"), "");

      await expect(
        run(
          setWorkspaceRefs(f.host, pin, [
            {
              ref: "refs/lando/workspaces/received",
              commit,
              expected: undefined,
            },
          ]),
        ),
      ).rejects.toMatchObject({
        reason: "git-failed",
        message: expect.stringContaining("received.lock"),
        remediation: expect.stringMatching(/no other Git command.*delete .*received\.lock/su),
      });
    }));

  test("refuses names outside the workspace namespace and commits the repository does not hold", () =>
    withGitFixture(async (f) => {
      const source = await f.init("source");
      await f.file(source, "file", "base\n");
      const commit = f.commit(source);
      const pin = await run(pinGitWorktree(f.host, source));
      const ref = "refs/lando/workspaces/received";

      for (const name of ["refs/heads/main", `${ref}/base`, "refs/lando/workspaces/-x~1", "HEAD"])
        await expect(
          run(setWorkspaceRefs(f.host, pin, [{ ref: name, commit, expected: undefined }])),
        ).rejects.toMatchObject({
          reason: "ref-conflict",
        });
      await expect(
        run(setWorkspaceRefs(f.host, pin, [{ ref, commit: `${"0".repeat(39)}1`, expected: undefined }])),
      ).rejects.toMatchObject({ reason: "commit-missing" });
      f.git(source, "symbolic-ref", ref, "refs/heads/main");
      await expect(
        run(setWorkspaceRefs(f.host, pin, [{ ref, commit, expected: undefined }])),
      ).rejects.toMatchObject({
        reason: "ref-conflict",
      });
      expect(f.git(source, "for-each-ref", "--format=%(refname) %(symref)")).toBe(
        `refs/heads/main \n${ref} refs/heads/main`,
      );
    }));
});
