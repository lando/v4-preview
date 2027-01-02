import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { invalidateAppToolingCaches } from "@lando/engine/cache/command-index-writer";
import { readGlobalResolution } from "@lando/engine/global-app/resolution";
import { loadPastOlderGlobalDist } from "@lando/engine/global-app/service";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { admitProjectPlugins } from "@lando/engine/plugins/project-plugins";
import {
  ProjectApprovalRootPin,
  missingProjectApproval,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
  withProjectApprovalTransaction,
} from "@lando/engine/project-approval/authorize";
import { projectEnvironmentApprovalLayer } from "@lando/engine/project-approval/environment";
import { projectGitApprovalLayer } from "@lando/engine/project-approval/git";
import { admitProjectHostCode } from "@lando/engine/project-approval/host-code";
import { itemsForReport } from "@lando/engine/project-approval/masking";
import { makeHostApprovalStore } from "@lando/engine/project-approval/store";
import { admitProjectCode, revokeProjectHostApproval } from "@lando/engine/project-approval/typescript";
import { layerDefault as landofileLayer, loadLandofileLayers } from "@lando/engine/services/landofile-live";
import { type PendingApproval, typeScriptApproval } from "@lando/landofile/approval-text";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { discoverForOperation } from "@lando/landofile/operation-discovery";
import { canonicalJson } from "@lando/sdk/digest";
import {
  CommandInputValidationError,
  HostApprovalRequest,
  HostApprovalRequiredError,
  LandofileNotFoundError,
  PluginManifestError,
} from "@lando/sdk/errors";
import { hostApprovalItemLines, hostApprovalLimits, quoteProjectText } from "@lando/sdk/renderer";
import { AbsolutePath } from "@lando/sdk/schema";
import { LandofileService, PathsService, StateStore } from "@lando/sdk/services";
import { uiCode, uiDocument, uiVerdict } from "@lando/sdk/ui";
import { Effect, Result, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context.ts";
import { builtInMeta } from "../built-in-command-meta.ts";
import { invocationProjectPlugins } from "../project-plugin-services.ts";
import { uiDocumentResult } from "../renderer-boundary.ts";
import type { LandoCommandSpec } from "../spec/command-spec.ts";
import { booleanFlag, specArgsOf, specFlagsOf } from "../spec/input-coercion.ts";

const AppTrustResult = Schema.Union([
  Schema.Struct({ action: Schema.Literal("list"), roots: Schema.Array(Schema.String) }),
  Schema.Struct({
    appRoot: Schema.String,
    action: Schema.Literals(["approved", "revoked"]),
    items: Schema.Array(HostApprovalRequest).annotate({
      description: "Everything the approval lets the project do on this computer.",
    }),
  }),
]);

const run = Effect.fn("AppTrustCommand.run")(function* (input: unknown) {
  const { action } = specArgsOf(input);
  const revoke = booleanFlag(specFlagsOf(input), "revoke");
  if (action !== undefined && (revoke || (action !== "list" && action !== "revoke")))
    return yield* new CommandInputValidationError({
      target: "app:trust",
      kind: "arg",
      field: "action",
      reason: revoke ? "conflict" : "invalid",
      message: "Expected list or revoke without --revoke.",
      remediation:
        "Run `lando app:trust list` to audit approvals or `lando app:trust revoke` in the project to remove them.",
    });
  if (action === "list") {
    if (typeof input !== "object" || input === null || !("hostIo" in input) || input.hostIo !== "cli")
      return yield* new CommandInputValidationError({
        target: "app:trust",
        kind: "arg",
        field: "action",
        reason: "invalid",
        message: "The project approval list is available only in the native CLI.",
        remediation: "Run `lando app:trust list` in a terminal.",
      });
    const store = yield* makeHostApprovalStore(yield* StateStore);
    return { action: "list" as const, roots: yield* store.listRoots };
  }
  const invocation = yield* CliInvocation;
  const { cwd } = invocation;
  const {
    globalAppRoot: globalRoot,
    roots: { userCacheRoot },
  } = yield* PathsService;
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
  if (revoke || action === "revoke") {
    yield* revokeProjectHostApproval(root, pin);
    yield* invalidateAppToolingCaches({ cacheRoot: userCacheRoot });
    return { appRoot: root, action: "revoked" as const, items: [] };
  }

  const graph = yield* PluginContributionGraph;
  for (const { source, loadFailure } of graph.plugins)
    if (source === "app" && loadFailure !== undefined) return yield* loadFailure;
  const unusable = graph.diagnostics?.find(
    ({ _tag, loser }) => _tag === "PluginManifestError" && loser?.source === "app",
  );
  if (unusable !== undefined)
    return yield* new PluginManifestError({
      message: unusable.message,
      ...(unusable.loser === undefined ? {} : { pluginName: unusable.loser.pluginName }),
      issues: [],
      remediation: unusable.remediation,
    });
  return yield* withProjectApprovalTransaction(
    Effect.gen(function* () {
      const layers = yield* presentLandofileLayers(root);
      const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
      yield* admitProjectCode({ appRoot: root, files }, () => Effect.succeed(true));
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
        Effect.provide(projectEnvironmentApprovalLayer(root)),
      );
      const hostCode = yield* admitProjectHostCode(authored);
      // Last, so that what is saved is what this command ran with, and still there.
      const selection = managed ? undefined : yield* invocationProjectPlugins(root, invocation);
      yield* admitProjectPlugins(selection, "check");
      if (!managed && canonicalJson(selection?.coordinates) !== canonicalJson(graph.projectPluginCoordinates))
        return yield* new HostApprovalRequiredError({
          appRoot: root,
          items: [{ kind: "project-root", file: root, path: [] }],
          message: "The project's own plugins changed while Lando was reading the project.",
          remediation: "Wait until nothing changes the plugins, then run the command again.",
        });
      return {
        appRoot: root,
        action: "approved" as const,
        items: yield* itemsForReport([
          ...files.map(typeScriptApproval),
          ...(selection?.items ?? []),
          ...gitItems,
          ...hostCode,
        ]),
      };
    }),
    root,
  ).pipe(Effect.provideService(ProjectApprovalRootPin, pin));
});

export const appTrustSpec = {
  ...builtInMeta("app:trust"),
  resultSchema: AppTrustResult,
  run,
  // Only an approval needs the plugins of the project.
  prepareExecution: ({ input }) =>
    Result.succeed(
      specArgsOf(input).action === undefined && !booleanFlag(specFlagsOf(input), "revoke")
        ? {}
        : { withoutAppPlugins: true as const },
    ),
  render: (result) => {
    if (result.action === "list") {
      const lines = result.roots.map((path) => quoteProjectText(path));
      const text = lines.length === 0 ? "No saved project host approvals." : lines.join("\n");
      return uiDocumentResult(
        uiDocument({
          title: "Projects with saved host approvals",
          tone: "info",
          blocks: [uiCode(text, { language: "text" })],
        }),
        text,
      );
    }
    const { appRoot, action, items } = result;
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
