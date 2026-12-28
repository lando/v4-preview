import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGitTransport } from "@lando/git/transport";
import { resolveLandofileIncludes } from "@lando/landofile/includes";
import { AuthorizeProjectGitHostAccess } from "@lando/landofile/ports";
import { InteractionService, StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { projectGitApprovalLayer } from "../../src/project-approval/git.ts";
import { service as processRunner } from "../../src/services/process-runner.ts";

test("the project include returns a tagged refusal before dispatching host Git", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-git-approval-")));
  try {
    const runner = { ...processRunner, run: () => Effect.die("unapproved host Git ran") };
    const stateStore = makeStateStore({
      privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
      roots: {
        userConfRoot: join(root, "conf"),
        userDataRoot: join(root, "data"),
        userCacheRoot: join(root, "cache"),
        systemPluginRoot: join(root, "plugins"),
      },
    });
    const file = join(root, ".lando.yml");
    const url = "git@example.test:team/assets.git";
    const include = resolveLandofileIncludes({
      appRoot: root,
      sourcePath: file,
      landofile: { includes: [{ source: url, path: "example.yml" }] },
      stateStore,
      ports: {
        resolveUserCacheRoot: () => join(root, "cache"),
        resolveUserIncludesDir: () => join(root, "conf", "includes"),
        sources: { git: makeGitTransport(runner) },
      },
    });
    expect((await Effect.runPromise(Effect.flip(include)))._tag).toBe("HostApprovalRequiredError");
    const rejected = await Effect.runPromise(
      include.pipe(
        Effect.flip,
        Effect.provide(projectGitApprovalLayer()),
        Effect.provideService(StateStore, stateStore),
      ),
    );
    expect({ tag: rejected._tag, message: rejected.message }).toMatchObject({
      tag: "HostApprovalRequiredError",
    });
    if (rejected._tag === "HostApprovalRequiredError") {
      expect(rejected.appRoot).toBe(root);
      expect(rejected.items).toMatchObject([
        {
          kind: "git-credentials",
          file,
          path: ["includes", 0],
          detail: expect.arrayContaining([expect.stringContaining(url)]),
        },
      ]);
    }
    const requireRepository = (url: string) =>
      Effect.flatMap(AuthorizeProjectGitHostAccess, (authorize) => {
        if (authorize === undefined) return Effect.die("missing project authorization");
        return authorize({
          appRoot: root,
          url,
          authentication: "ssh",
          origin: { file, layer: "canonical", path: [] },
        });
      });
    await Effect.runPromise(
      requireRepository(url).pipe(
        Effect.provide(projectGitApprovalLayer(root)),
        Effect.provideService(StateStore, stateStore),
      ),
    );
    await Effect.runPromise(
      requireRepository(url).pipe(
        Effect.provide(projectGitApprovalLayer()),
        Effect.provideService(StateStore, stateStore),
      ),
    );
    const other = await Effect.runPromise(
      requireRepository("git@example.test:team/other.git").pipe(
        Effect.flip,
        Effect.provide(projectGitApprovalLayer()),
        Effect.provideService(StateStore, stateStore),
      ),
    );
    expect(other._tag).toBe("HostApprovalRequiredError");
    let confirmation: string | undefined;
    await Effect.runPromise(
      requireRepository("git@example.test:team/other.git").pipe(
        Effect.provide(projectGitApprovalLayer()),
        Effect.provideService(InteractionService, {
          id: "test",
          isInteractive: Effect.succeed(true),
          prompt: () => Effect.die("unexpected prompt"),
          promptAll: () => Effect.die("unexpected prompt"),
          select: () => Effect.die("unexpected selection"),
          secret: () => Effect.die("unexpected credential prompt"),
          confirm: ({ message, default: defaultAnswer }) =>
            Effect.sync(() => {
              expect(defaultAnswer).toBe(false);
              confirmation = message;
              return true;
            }),
        }),
        Effect.provideService(StateStore, stateStore),
      ),
    );
    expect(confirmation).toContain(`${root} wants to use your computer:`);
    expect(confirmation).toContain("git@example.test:team/other.git\n    from .lando.yml");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
