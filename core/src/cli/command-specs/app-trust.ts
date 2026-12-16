import { join } from "node:path";
import {
  ProjectApprovalRootPin,
  missingProjectApproval,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
  withProjectApprovalTransaction,
} from "@lando/engine/project-approval/authorize";
import { admitProjectEvents } from "@lando/engine/project-approval/events";
import { admitProjectExposures } from "@lando/engine/project-approval/exposure";
import { projectGitApprovalLayer } from "@lando/engine/project-approval/git";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { admitProjectTooling } from "@lando/engine/project-approval/tooling";
import { admitProjectTypeScript, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { layerDefault as landofileLayer, loadLandofileLayers } from "@lando/engine/services/landofile-live";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { LandofileNotFoundError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { LandofileService, PathsService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context.ts";
import { builtInMeta } from "../built-in-command-meta.ts";
import type { LandoCommandSpec } from "../spec/command-spec.ts";
import { booleanFlag, specFlagsOf } from "../spec/input-coercion.ts";

const AppTrustResult = Schema.Struct({
  appRoot: Schema.String,
  action: Schema.Literals(["approved", "revoked"]),
  files: Schema.Array(Schema.String),
});

const run = Effect.fn("AppTrustCommand.run")(function* (input: unknown) {
  const { cwd } = yield* CliInvocation;
  const discovered = yield* discoverForOperation(cwd);
  const globalRoot = (yield* PathsService).globalAppRoot;
  const managed = discovered.kind !== "found";
  const appRoot = discovered.kind === "found" ? discovered.directory : globalRoot;
  const { pin, root } = yield* Effect.tryPromise({
    try: async () => {
      const pin = await pinProjectApprovalRoot(appRoot);
      return { pin, root: (await verifyNativeProjectRootPin(pin, managed ? cwd : appRoot)).root };
    },
    catch: () =>
      managed
        ? new LandofileNotFoundError({
            cwd,
            message: "No project Landofile was found.",
            remediation: "Run this command from a directory inside the project.",
          })
        : missingProjectApproval(appRoot, [{ kind: "project-root", file: appRoot, path: [] }]),
  });
  if (booleanFlag(specFlagsOf(input), "revoke")) {
    yield* revokeProjectHostApproval(root);
    return { appRoot: root, action: "revoked" as const, files: [] };
  }

  return yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      const layers = yield* presentLandofileLayers(root);
      const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
      yield* admitProjectTypeScript(root, files, () => Effect.succeed(true));
      const scripts = yield* admitProjectScripts(root, () => Effect.succeed(true));
      const authored = yield* (
        managed
          ? loadLandofileLayers(root, join(root, ".lando.yml"), { name: "global" })
          : Effect.flatMap(LandofileService, (service) => service.discover).pipe(
              Effect.provide(landofileLayer),
            )
      ).pipe(Effect.provide(projectGitApprovalLayer(root)));
      const tooling = yield* admitProjectTooling(authored);
      const events = yield* admitProjectEvents(authored);
      const exposures = yield* admitProjectExposures(authored);
      return {
        appRoot: root,
        action: "approved" as const,
        files: [...new Set([...files, ...scripts, ...tooling, ...events, ...exposures])],
      };
    }),
  ).pipe(Effect.provideService(ProjectApprovalRootPin, pin));
});

export const appTrustSpec = {
  ...builtInMeta("app:trust"),
  resultSchema: AppTrustResult,
  run,
  render: ({ appRoot, action, files }) => {
    const root = escapeDiagnosticText(appRoot);
    if (action === "revoked") return `Revoked project host approvals for ${root}.`;
    if (files.length === 0) return `No project host access to approve in ${root}.`;
    return [`Approved project host access for ${root}.`, ...files.map(escapeDiagnosticText)].join("\n");
  },
} satisfies LandoCommandSpec<typeof AppTrustResult.Type>;
