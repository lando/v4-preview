import { realpathSync } from "node:fs";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";
import { projectTypeScriptApprovalLayer } from "../../src/project-approval/typescript.ts";
import { layer as processRunnerLayer } from "../../src/services/process-runner.ts";

export const approvedTypeScriptFixture = (root: string) => {
  const canonical = realpathSync(root);
  return projectTypeScriptApprovalLayer(({ appRoot }) => Effect.succeed(appRoot === canonical)).pipe(
    Layer.provide(Layer.merge(processRunnerLayer, Layer.succeed(StateStore, makeTestStateStore().service))),
  );
};
