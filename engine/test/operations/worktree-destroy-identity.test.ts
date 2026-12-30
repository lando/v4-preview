import { expect, test } from "bun:test";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { AbsolutePath, ProviderId, planAppIdentity } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { destroyAppWorktree } from "../../src/operations/app-worktree.ts";
import { ProjectApprovalRootPin, pinProjectApprovalRoot } from "../../src/project-approval/authorize.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeHarness } from "./destroy-progress-topology-support.ts";

test.each([
  { replaced: "checkout", during: "confirmation", remove: true, force: false },
  { replaced: "registration", during: "confirmation", remove: true, force: true },
  { replaced: "registration", during: "confirmation", remove: false, force: false },
  { replaced: "caller", during: "confirmation", remove: false, force: false },
  { replaced: "registration", during: "teardown", remove: true, force: false },
  { replaced: "checkout", during: "teardown", remove: true, force: true },
] as const)(
  "refuses a replaced $replaced during $during (remove: $remove, force: $force)",
  async ({ replaced, during, remove, force }) => {
    const parent = await realpath(makeProcessTestDir("lando-destroy-identity-"));
    const repo = join(parent, "repo");
    const caller = join(repo, "nested");
    const root = AbsolutePath.make(join(parent, "linked"));
    await mkdir(caller, { recursive: true });
    await writeFile(join(caller, ".lando.yml"), "name: caller\n");
    const pin = await pinProjectApprovalRoot(caller);
    const git = (cwd: string, ...args: readonly string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd,
        env: { ...process.env, HOME: parent, GIT_CONFIG_GLOBAL: "", GIT_CONFIG_NOSYSTEM: "1" },
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    git(repo, "init", "--quiet", "-b", "main");
    git(repo, "-c", "user.name=Test", "-c", "user.email=a@b", "commit", "-qm", "Initial", "--allow-empty");
    git(repo, "worktree", "add", "-b", "feature", root);
    const replace = Effect.promise(async () => {
      switch (replaced) {
        case "checkout":
          git(repo, "worktree", "remove", root);
          git(repo, "worktree", "add", root, "feature");
          break;
        case "registration": {
          const file = join(git(root, "rev-parse", "--absolute-git-dir"), "gitdir");
          const original = join(parent, "original");
          await rename(file, original);
          await writeFile(file, await Bun.file(original).bytes());
          break;
        }
        case "caller":
          await rename(caller, join(parent, "original"));
          await mkdir(caller);
          break;
        default:
          return replaced satisfies never;
      }
    });
    const plan = makeAppliedAppPlanFixture({
      root,
      provider: ProviderId.make("lando"),
      identity: planAppIdentity({ root }),
    });
    let applied = true;
    const harness = makeHarness({
      destroyEffect: Effect.gen(function* () {
        applied = false;
        if (during === "teardown") yield* replace;
      }),
    });
    const result = await Effect.runPromise(
      RuntimeProviderRegistry.use((base) => {
        const registry = makeTestRuntimeProviderRegistry({
          base,
          resolveAppliedPlan: (at) => Effect.sync(() => (applied && at === root ? plan : undefined)),
          appliedPlansFor: (at) => Effect.sync(() => (applied && at === root ? [plan] : [])),
        });
        return destroyAppWorktree({ name: root, removeGitWorktree: remove, force }, () =>
          during === "confirmation" ? replace : Effect.void,
        ).pipe(Effect.provideService(RuntimeProviderRegistry, registry));
      }).pipe(
        (effect) => withAppDiscovery(caller, effect),
        Effect.provideService(ProjectApprovalRootPin, pin),
        Effect.provide(BunProcessRunner.layer),
        Effect.provide(harness.layer),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure:
        replaced === "caller"
          ? { _tag: "HostApprovalRequiredError", appRoot: caller }
          : { _tag: "AppWorktreeError", reason: "worktree-changed", path: root },
    });
    expect(applied).toBe(during === "confirmation");
    expect(git(root, "branch", "--show-current")).toBe("feature");
  },
);
