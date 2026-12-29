import { expect, test } from "bun:test";
import { mkdir, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { inWorktreeTarget, pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { ProjectApprovalRootPin, pinProjectApprovalRoot } from "../../src/project-approval/authorize.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { approveStartGate } from "./checkpoint-seed-fixture.ts";

const fixture = async () => {
  const parent = await realpath(makeProcessTestDir("lando-worktree-approval-"));
  const source = AbsolutePath.make(join(parent, "shop"));
  const target = AbsolutePath.make(join(parent, "feature"));
  await mkdir(source);
  await mkdir(target);
  const pin = await pinProjectApprovalRoot(source);
  const selected = await Effect.runPromise(pinWorktreeTarget(source, target));
  return { source, target, pin, selected };
};

const replace = async (root: AbsolutePath) => {
  await rename(root, `${root}-original`);
  await mkdir(root);
};

test.each(["source", "target"] as const)(
  "replacing the %s at the same path prevents entering worktree activation",
  async (which) => {
    const worktree = await fixture();
    const root = worktree[which];
    await replace(root);
    const failure = await Effect.runPromise(
      inWorktreeTarget(worktree.selected, Effect.void).pipe(
        Effect.provideService(ProjectApprovalRootPin, worktree.pin),
        Effect.flip,
      ),
    );
    expect(failure).toMatchObject({ _tag: "HostApprovalRequiredError", appRoot: root });
  },
);

test("a saved approval cannot authorize a directory substituted during worktree startup", async () => {
  const { target, selected, pin } = await fixture();
  const approve = approveStartGate({ name: "shop-feature", root: target }).pipe(
    Effect.provide(makeTestStateStore().layer),
  );
  await Effect.runPromise(approve);
  const startup = Effect.promise(() => replace(target)).pipe(Effect.andThen(approve));
  const failure = await Effect.runPromise(
    inWorktreeTarget(selected, startup).pipe(Effect.provideService(ProjectApprovalRootPin, pin), Effect.flip),
  );
  expect(failure).toMatchObject({ _tag: "HostApprovalRequiredError", appRoot: target });
});
