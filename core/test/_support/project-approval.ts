import { realpathSync } from "node:fs";
import { projectScriptApprovalLayer } from "@lando/engine/project-approval/scripts";
import { projectTypeScriptApprovalLayer } from "@lando/engine/project-approval/typescript";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";

const fixtureDecision = (root: string) => {
  const canonical = realpathSync(root);
  return ({ appRoot }: { readonly appRoot: string }) => Effect.succeed(appRoot === canonical);
};

const fixtureStateStore = () => Layer.succeed(StateStore, makeTestStateStore().service);

export const approvedTypeScriptFixtureLayer = (root: string) =>
  projectTypeScriptApprovalLayer(fixtureDecision(root)).pipe(
    Layer.provide(Layer.merge(processRunnerLayer, fixtureStateStore())),
  );

export const approvedScriptFixtureLayer = (root: string) =>
  projectScriptApprovalLayer(fixtureDecision(root)).pipe(Layer.provide(fixtureStateStore()));
