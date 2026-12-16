import { realpath } from "node:fs/promises";
import { admitProjectEvents } from "@lando/engine/project-approval/events";
import { admitProjectExposures } from "@lando/engine/project-approval/exposure";
import { projectGitApprovalLayer } from "@lando/engine/project-approval/git";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { admitProjectTooling } from "@lando/engine/project-approval/tooling";
import { admitProjectTypeScript, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { layerDefault as landofileLayer } from "@lando/engine/services/landofile-live";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { LandofileNotFoundError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { LandofileService } from "@lando/sdk/services";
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
  if (discovered.kind !== "found") {
    return yield* new LandofileNotFoundError({
      cwd,
      message: "No project Landofile was found.",
      remediation: "Run this command from a directory inside the project.",
    });
  }
  const appRoot = discovered.directory;
  if (booleanFlag(specFlagsOf(input), "revoke")) {
    yield* revokeProjectHostApproval(appRoot);
    return { appRoot, action: "revoked" as const, files: [] };
  }

  const layers = yield* presentLandofileLayers(appRoot);
  const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
  yield* admitProjectTypeScript(appRoot, files, () => Effect.succeed(true));
  const scripts = yield* admitProjectScripts(appRoot, () => Effect.succeed(true));
  const root = yield* Effect.tryPromise({
    try: () => realpath(appRoot),
    catch: () =>
      new LandofileNotFoundError({
        cwd,
        message: "The project root is no longer available.",
        remediation: "Check the project location and retry.",
      }),
  });
  const authored = yield* Effect.flatMap(LandofileService, (service) => service.discover).pipe(
    Effect.provide(landofileLayer),
    Effect.provide(projectGitApprovalLayer(root)),
  );
  const tooling = yield* admitProjectTooling(authored);
  const events = yield* admitProjectEvents(authored);
  const exposures = yield* admitProjectExposures(authored);
  return {
    appRoot,
    action: "approved" as const,
    files: [...new Set([...files, ...scripts, ...tooling, ...events, ...exposures])],
  };
});

export const appTrustSpec = {
  ...builtInMeta("app:trust"),
  resultSchema: AppTrustResult,
  run,
  render: ({ appRoot, action, files }) => {
    const root = escapeDiagnosticText(appRoot);
    if (action === "revoked") return `Revoked project host approvals for ${root}.`;
    if (files.length === 0) return `No project host code to approve in ${root}.`;
    return [`Approved project host code for ${root}.`, ...files.map(escapeDiagnosticText)].join("\n");
  },
} satisfies LandoCommandSpec<typeof AppTrustResult.Type>;
