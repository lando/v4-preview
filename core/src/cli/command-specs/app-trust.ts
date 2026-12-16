import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { admitProjectTypeScript, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { LandofileNotFoundError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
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
  return { appRoot, action: "approved" as const, files: [...files, ...scripts] };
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
