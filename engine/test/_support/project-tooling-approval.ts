import { realpathSync } from "node:fs";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { projectEventApprovalLayer } from "../../src/project-approval/events.ts";
import { projectToolingApprovalLayer } from "../../src/project-approval/tooling.ts";

export const approvedToolingFixture = (root: string) => {
  const canonical = realpathSync(root);
  const decide = ({ appRoot }: { readonly appRoot: string }) => Effect.succeed(appRoot === canonical);
  return Layer.merge(
    projectToolingApprovalLayer(undefined, decide),
    projectEventApprovalLayer(undefined, decide),
  ).pipe(Layer.provide(Layer.succeed(StateStore, makeTestStateStore().service)));
};
