import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { projectExposureApprovalLayer } from "@lando/engine/project-approval/exposure";
import { projectScriptApprovalLayer } from "@lando/engine/project-approval/scripts";
import { projectTypeScriptApprovalLayer } from "@lando/engine/project-approval/typescript";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { isPathWithin } from "@lando/paths";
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

export const approvedScratchFixtureLayer = (source: string, scratch: string) => {
  const root = realpathSync(source);
  const scratchRoot = join(realpathSync(dirname(scratch)), basename(scratch));
  const decide = ({ appRoot }: { readonly appRoot: string }) =>
    Effect.succeed(appRoot === root || isPathWithin(scratchRoot, appRoot));
  return Layer.merge(
    projectTypeScriptApprovalLayer(decide),
    projectExposureApprovalLayer(undefined, decide),
  ).pipe(Layer.provide(Layer.merge(processRunnerLayer, fixtureStateStore())));
};
