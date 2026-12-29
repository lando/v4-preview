import { realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ProjectApprovals, projectApprovalLayer } from "@lando/engine/project-approval/authorize";
import { readApprovedProjectScript } from "@lando/engine/project-approval/scripts";
import { projectTypeScriptApprovalLayer } from "@lando/engine/project-approval/typescript";
import { layer as processRunnerLayer } from "@lando/engine/services/process-runner";
import { bunShellScriptPaths } from "@lando/landofile/bun-sh-discovery";
import { isPathWithin } from "@lando/paths";
import { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer } from "effect";

const fixtureDecision = (root: string) => {
  const canonical = realpathSync(root);
  return ({ appRoot }: { readonly appRoot: string }) => Effect.succeed(appRoot === canonical);
};

/** The user has approved everything a project asks for. */
export const approvedProjectsLayer = Layer.succeed(ProjectApprovals, () => Effect.void);

const fixtureStateStore = () => Layer.succeed(StateStore, makeTestStateStore().service);

export const approvedTypeScriptFixtureLayer = (root: string) =>
  projectTypeScriptApprovalLayer(fixtureDecision(root)).pipe(
    Layer.provide(Layer.merge(processRunnerLayer, fixtureStateStore())),
  );

export const approvedScriptFixtureLayer = (root: string) =>
  projectApprovalLayer(undefined, fixtureDecision(root)).pipe(Layer.provide(fixtureStateStore()));

export const approvedScratchFixtureLayer = (source: string, scratch: string) => {
  const root = realpathSync(source);
  const scratchRoot = join(realpathSync(dirname(scratch)), basename(scratch));
  const decide = ({ appRoot }: { readonly appRoot: string }) =>
    Effect.succeed(appRoot === root || isPathWithin(scratchRoot, appRoot));
  return Layer.merge(projectTypeScriptApprovalLayer(decide), projectApprovalLayer(undefined, decide)).pipe(
    Layer.provide(Layer.merge(processRunnerLayer, fixtureStateStore())),
  );
};

/** A user who runs each script of the project at `root` once and says yes, on the given state store. */
export const approveProjectScripts = (root: string) =>
  bunShellScriptPaths(root).pipe(
    Effect.flatMap((scripts) =>
      Effect.forEach(scripts, ({ absolutePath, relativePath }) =>
        readApprovedProjectScript(root, absolutePath, relativePath),
      ),
    ),
    Effect.provide(projectApprovalLayer(undefined, fixtureDecision(root))),
  );
