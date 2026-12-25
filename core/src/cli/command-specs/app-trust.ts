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
import { itemsForReport } from "@lando/engine/project-approval/masking";
import { admitProjectScripts } from "@lando/engine/project-approval/scripts";
import { admitProjectTypeScript, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { layerDefault as landofileLayer, loadLandofileLayers } from "@lando/engine/services/landofile-live";
import { type PendingApproval, typeScriptApproval } from "@lando/landofile/approval-text";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { HostApprovalRequest, LandofileNotFoundError } from "@lando/sdk/errors";
import { hostApprovalItemLines, hostApprovalLimits, quoteProjectText } from "@lando/sdk/renderer";
import { AbsolutePath } from "@lando/sdk/schema";
import { LandofileService, PathsService } from "@lando/sdk/services";
import { uiCode, uiDocument, uiVerdict } from "@lando/sdk/ui";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context.ts";
import { builtInMeta } from "../built-in-command-meta.ts";
import { uiDocumentResult } from "../renderer-boundary.ts";
import type { LandoCommandSpec } from "../spec/command-spec.ts";
import { booleanFlag, specFlagsOf } from "../spec/input-coercion.ts";

const AppTrustResult = Schema.Struct({
  appRoot: Schema.String,
  action: Schema.Literals(["approved", "revoked"]),
  items: Schema.Array(HostApprovalRequest).annotate({
    description: "Everything the approval lets the project do on this computer.",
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
    return { appRoot: root, action: "revoked" as const, items: [] };
  }

  return yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      const layers = yield* presentLandofileLayers(root);
      const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
      yield* admitProjectTypeScript(root, files, () => Effect.succeed(true));
      const scriptItems = yield* admitProjectScripts(root, () => Effect.succeed(true));
      const gitItems: PendingApproval[] = [];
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
          projectGitApprovalLayer(root, undefined, (item) => {
            gitItems.push(item);
          }),
        ),
      );
      // Before host code: resolving the tasks that service types add reads files a mount can expose.
      const exposures = yield* admitProjectExposures(authored);
      const hostCode = yield* admitProjectHostCode(authored);
      return {
        appRoot: root,
        action: "approved" as const,
        items: yield* itemsForReport([
          ...files.map(typeScriptApproval),
          ...scriptItems,
          ...gitItems,
          ...exposures,
          ...hostCode,
        ]),
      };
    }),
  ).pipe(Effect.provideService(ProjectApprovalRootPin, pin));
});

export const appTrustSpec = {
  ...builtInMeta("app:trust"),
  resultSchema: AppTrustResult,
  run,
  render: ({ appRoot, action, items }) => {
    const root = quoteProjectText(appRoot);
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
    if (items.length === 0)
      return uiDocumentResult(
        uiVerdict({
          title: "No project host access to approve",
          tone: "info",
          variant: "compact",
          subtitle: root,
        }),
        `No project host access to approve in ${root}.`,
      );
    const limits = hostApprovalLimits(items);
    const blocks = [
      ...items.map((item) => hostApprovalItemLines(item, appRoot).join("\n")),
      ...(limits === undefined ? [] : [limits]),
    ];
    return uiDocumentResult(
      uiDocument({
        title: "Project host access approved",
        tone: "ok",
        subtitle: root,
        blocks: blocks.map((block) => uiCode(block, { language: "text" })),
      }),
      [`Approved for ${root}:`, ...blocks].join("\n\n"),
    );
  },
} satisfies LandoCommandSpec<typeof AppTrustResult.Type>;
