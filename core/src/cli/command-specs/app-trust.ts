import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { readGlobalResolution } from "@lando/engine/global-app/resolution";
import { loadPastOlderGlobalDist } from "@lando/engine/global-app/service";
import {
  ProjectApprovalRootPin,
  missingProjectApproval,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
  withProjectApprovalTransaction,
} from "@lando/engine/project-approval/authorize";
import { admitProjectExposures } from "@lando/engine/project-approval/exposure";
import { projectGitApprovalLayer } from "@lando/engine/project-approval/git";
import { admitProjectHostCode } from "@lando/engine/project-approval/host-code";
import {
  ApprovedOutsideFile,
  ApprovedOutsidePath,
  describeOutsideFile,
} from "@lando/engine/project-approval/outside-files";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { admitProjectTypeScript, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { layerDefault as landofileLayer, loadLandofileLayers } from "@lando/engine/services/landofile-live";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { LandofileNotFoundError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { AbsolutePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { LandofileService, PathsService } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context.ts";
import { builtInMeta } from "../built-in-command-meta.ts";
import { uiDocumentResult } from "../renderer-boundary.ts";
import type { LandoCommandSpec } from "../spec/command-spec.ts";
import { booleanFlag, specFlagsOf } from "../spec/input-coercion.ts";

const AppTrustResult = Schema.Struct({
  appRoot: Schema.String,
  action: Schema.Literals(["approved", "revoked"]),
  files: Schema.Array(Schema.String),
  outsideFiles: Schema.Array(Schema.Union([ApprovedOutsideFile, ApprovedOutsidePath])).annotate({
    description:
      "Files and folders outside the project that the approval covers: those event steps read, write or act on (`step`), and those mounts and secrets give a container (`setting`).",
  }),
});

const run = Effect.fn("AppTrustCommand.run")(function* (input: unknown) {
  const { cwd } = yield* CliInvocation;
  const globalRoot = (yield* PathsService).globalAppRoot;
  const managedRoot = yield* Effect.tryPromise(async () => {
    const root = await realpath(globalRoot);
    return (await realpath(cwd)) === root ? root : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
  const appRoot = yield* Effect.gen(function* () {
    if (managedRoot !== undefined) return globalRoot;
    const discovered = yield* discoverForOperation(cwd);
    if (discovered.kind === "found") return discovered.directory;
    return yield* new LandofileNotFoundError({
      cwd,
      message: "No project Landofile was found.",
      remediation: "Run this command from a directory inside the project.",
    });
  });
  const managed = managedRoot !== undefined;
  const { pin, root } = yield* Effect.tryPromise({
    try: async () => {
      const pin = await pinProjectApprovalRoot(appRoot);
      const { root } = await verifyNativeProjectRootPin(pin, managed ? cwd : appRoot);
      if (managed && root !== managedRoot) throw new Error("Managed project root changed");
      return { pin, root };
    },
    catch: () => missingProjectApproval(appRoot, [{ kind: "project-root", file: appRoot, path: [] }]),
  });
  if (booleanFlag(specFlagsOf(input), "revoke")) {
    yield* revokeProjectHostApproval(root, pin);
    return { appRoot: root, action: "revoked" as const, files: [], outsideFiles: [] };
  }

  return yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      const layers = yield* presentLandofileLayers(root);
      const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
      yield* admitProjectTypeScript(root, files, () => Effect.succeed(true));
      const scripts = yield* admitProjectScripts(root, () => Effect.succeed(true));
      const gitFiles: string[] = [];
      const loadAuthored = Effect.gen(function* () {
        if (!managed) return yield* (yield* LandofileService).discover;
        const { composableServices } = yield* readGlobalResolution();
        return yield* loadPastOlderGlobalDist(
          AbsolutePath.make(join(root, ".lando.dist.yml")),
          composableServices,
          (generatedLayer) =>
            loadLandofileLayers(root, join(root, ".lando.yml"), { name: "global", generatedLayer }),
        );
      });
      const authored = yield* loadAuthored.pipe(
        Effect.provide(landofileLayer),
        Effect.provide(
          projectGitApprovalLayer(root, undefined, (file) => {
            gitFiles.push(file);
          }),
        ),
      );
      // Before host code: resolving the tasks that service types add reads files a mount can expose.
      const exposures = yield* admitProjectExposures(authored);
      const hostCode = yield* admitProjectHostCode(authored);
      return {
        appRoot: root,
        action: "approved" as const,
        files: [...new Set([...files, ...scripts, ...gitFiles, ...hostCode.files, ...exposures.files])],
        outsideFiles: [...hostCode.outsideFiles, ...exposures.outsideFiles],
      };
    }),
  ).pipe(Effect.provideService(ProjectApprovalRootPin, pin));
});

export const appTrustSpec = {
  ...builtInMeta("app:trust"),
  resultSchema: AppTrustResult,
  run,
  render: ({ appRoot, action, files, outsideFiles }) => {
    const root = escapeDiagnosticText(appRoot);
    if (action === "revoked") {
      return uiDocumentResult(
        uiVerdict({
          title: "Project host approvals revoked",
          tone: "ok",
          variant: "compact",
          subtitle: root,
        }),
        `Revoked project host approvals for ${root}.`,
      );
    }
    const outside = outsideFiles.map((entry) => ({
      label: escapeDiagnosticText(
        formatValidationIssuePath(("step" in entry ? entry.step : entry.setting).path),
      ),
      value: escapeDiagnosticText(describeOutsideFile(entry.path, entry.leadsTo)),
    }));
    return uiDocumentResult(
      uiVerdict({
        title: files.length === 0 ? "No project host access to approve" : "Project host access approved",
        tone: files.length === 0 ? "info" : "ok",
        ...(files.length === 0 ? { variant: "compact" as const } : {}),
        subtitle: root,
        rows: [
          ...files.map((file) => ({ label: escapeDiagnosticText(file), tone: "ok" as const })),
          ...outside.map((row) => ({ ...row, tone: "warn" as const })),
        ],
        ...(files.length === 0
          ? {}
          : { footer: `${files.length} ${files.length === 1 ? "file" : "files"} approved` }),
      }),
      files.length === 0
        ? `No project host access to approve in ${root}.`
        : [
            `Approved project host access for ${root}.`,
            ...files.map(escapeDiagnosticText),
            ...outside.map(({ label, value }) => `${label}: ${value}`),
          ].join("\n"),
    );
  },
} satisfies LandoCommandSpec<typeof AppTrustResult.Type>;
