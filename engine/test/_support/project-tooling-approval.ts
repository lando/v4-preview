import { realpathSync } from "node:fs";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";

export const approvedToolingFixture = (root: string) => {
  const canonical = realpathSync(root);
  const decide = ({ appRoot }: { readonly appRoot: string }) => Effect.succeed(appRoot === canonical);
  return projectApprovalLayer(undefined, decide).pipe(
    Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)),
  );
};
