import { chmod } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { type HostTreeCopyEntry, HostTreeCopyGuard } from "@lando/data-mover/host-tree-copy-guard";
import { folderAppName } from "@lando/landofile/app-name";
import { isLocalOverrideLayer, landofileLayerPaths } from "@lando/landofile/layers";
import { OperationDiscovery, withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import type { selectLandofileRoot } from "@lando/landofile/service";
import { makeExclusionMatcher } from "@lando/paths/exclusion-matcher";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, ScratchAppError } from "@lando/sdk/errors";
import { AbsolutePath, type DataTransferSpec } from "@lando/sdk/schema";
import type { DataMover, EventService, ProcessRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { pinProjectApprovalRoot } from "../project-approval/authorize.ts";
import { withScratchTypeScriptApproval } from "../project-approval/scratch-typescript.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { AdmittedScratchConfigSource } from "./config-source.ts";
import type { prepareForkAuthorDependencies } from "./fork-author-dependencies.ts";
import { DEFAULT_SCRATCH_EXCLUDES } from "./fork-author-layout.ts";
import { scratchForkCopyWarnings } from "./fork-copy-warning.ts";
import { explainExcludedForkInputs } from "./fork-input-exclusions.ts";
import { type ForkExcludeRule, type ForkPolicy, verifyScratchForkPolicy } from "./fork-policy.ts";
import type { AdmittedFork } from "./fork-source.ts";
import { compileScratchConfig, compileScratchForkRoot, selectCopiedScratchRoot } from "./landofile.ts";

type WorkspaceCopySource = {
  readonly appRoot: string;
  readonly lockfile?: string;
  readonly layers?: readonly { readonly filePath: string }[];
};

const copyScratchFork = Effect.fnUntraced(function* (
  source: WorkspaceCopySource,
  target: {
    readonly root: AbsolutePath;
    readonly policy: ForkPolicy;
    readonly excludes: readonly string[];
    readonly omitLocalOverrides: boolean;
    readonly admitted: AdmittedFork | undefined;
    readonly verify: Effect.Effect<void, ScratchAppError>;
  },
  services: {
    readonly mover: typeof DataMover.Service;
    readonly runner: typeof ProcessRunner.Service | undefined;
  },
) {
  const { appRoot, lockfile, layers = [] } = source;
  const { root, admitted } = target;
  const omitted = new Set(
    target.omitLocalOverrides
      ? landofileLayerPaths(root)
          .filter(isLocalOverrideLayer)
          .flatMap(({ yamlPath, typescriptPath }) => [basename(yamlPath), basename(typescriptPath)])
      : [],
  );
  const selectedFiles = layers.map(({ filePath }) => basename(filePath));
  if (lockfile !== undefined) selectedFiles.unshift(basename(lockfile));
  const protectedFiles = new Set(selectedFiles);
  const explicitRules: readonly ForkExcludeRule[] = [
    ...target.policy.rules,
    ...target.excludes.map((pattern, index) => ({ pattern, origin: { kind: "flag" as const, index } })),
  ];
  const defaults = makeExclusionMatcher(DEFAULT_SCRATCH_EXCLUDES);
  const explicit = makeExclusionMatcher(explicitRules, ({ pattern }) => pattern);
  const excludes = (path: string, directory: boolean) =>
    defaults(path, directory) !== undefined || explicit(path, directory) !== undefined;
  const excludedAliases = new Map<string, ForkExcludeRule>();
  const tsLayers = layers.flatMap(({ filePath }) => (filePath.endsWith(".ts") ? [filePath] : []));
  const projectedPaths = new Set<string>();
  let prepared: Effect.Success<ReturnType<typeof prepareForkAuthorDependencies>> | undefined;
  const prepareProjection =
    tsLayers.length === 0
      ? undefined
      : Effect.gen(function* () {
          if (services.runner === undefined)
            return yield* new DataTransferError({
              operation: "prepare-fork-author-dependencies",
              message: "TypeScript fork dependency discovery needs a host process runner.",
              remediation: "Use a Lando runtime with ProcessRunner configured.",
            });
          const author = yield* Effect.promise(() => import("./fork-author-dependencies.ts"));
          prepared = yield* author.prepareForkAuthorDependencies(
            {
              tsLayers,
              appRoot,
              destinationRoot: root,
              explicitExcludes: explicitRules,
              omittedLayers: [...omitted],
              selectedFiles,
            },
            services.runner,
          );
          for (const entry of prepared.projection.entries) projectedPaths.add(entry.destination);
          return prepared.projection;
        });
  const excludeByName = (path: string) =>
    !protectedFiles.has(path) && (omitted.has(path) || excludes(path, false));
  const filter = ({ relativePath, physicalRelativePath, kind }: HostTreeCopyEntry): boolean => {
    if (projectedPaths.has(relativePath)) return false;
    if (physicalRelativePath !== undefined && omitted.has(physicalRelativePath)) return false;
    if (protectedFiles.has(relativePath)) return true;
    const directory = kind === "directory" || kind === "directory-link";
    if (physicalRelativePath !== undefined && relativePath !== physicalRelativePath) {
      const rule = explicit(physicalRelativePath, directory);
      if (rule !== undefined) excludedAliases.set(relativePath, rule);
    }
    return (
      !omitted.has(relativePath) &&
      !excludes(relativePath, directory) &&
      (physicalRelativePath === undefined || !excludes(physicalRelativePath, directory))
    );
  };
  const transfer: DataTransferSpec = {
    from: { _tag: "hostPath", path: AbsolutePath.make(appRoot) },
    to: { _tag: "hostPath", path: root },
    overwrite: true,
  };
  // The transfer's first guard runs after pre-transfer subscribers, before opening the tree.
  const verifyPolicy = verifyScratchForkPolicy(appRoot, target.policy);
  const copy = Effect.scoped(services.mover.transfer(transfer)).pipe(
    Effect.provideService(HostTreeCopyGuard, {
      transfer,
      ...(prepareProjection === undefined ? {} : { prepareProjection }),
      excludeByName,
      filter,
      verify: target.verify.pipe(
        Effect.andThen(verifyPolicy),
        mapFailures(
          (cause) =>
            new DataTransferError({
              operation: "verify-host-tree-source",
              message: cause.message,
              remediation: cause.remediation,
              cause,
            }),
        ),
      ),
    }),
  );
  const guarded =
    admitted === undefined
      ? withDiscoveryCwd(appRoot, copy)
      : copy.pipe(Effect.provideService(OperationDiscovery, admitted.discovery));
  // The copy gives the root its source's mode last; until then a private source must not be readable here.
  const keepPrivate = Effect.tryPromise({
    try: () => chmod(root, 0o700),
    catch: (cause) =>
      new ScratchAppError({
        operation: "materialize",
        message: `Unable to make the scratch app directory at ${root} private for the copy.`,
        cause,
        remediation: "Check that Lando's data directory is writable, then retry.",
      }),
  });
  const result = yield* target.verify.pipe(
    Effect.andThen(keepPrivate),
    Effect.andThen(guarded),
    Effect.tap(target.verify),
    Effect.tap(verifyPolicy),
    Effect.tap(() => prepared?.projection.verify ?? Effect.void),
    mapFailures((cause) => {
      if (cause instanceof ScratchAppError) return cause;
      if (
        cause instanceof DataTransferError &&
        cause.operation === "verify-host-tree-source" &&
        cause.cause instanceof ScratchAppError
      )
        return cause.cause;
      return new ScratchAppError({
        operation: "materialize",
        message: `Unable to copy the source app root into the scratch app at ${root}: ${cause.message}`,
        cause:
          cause instanceof DataTransferError && cause.operation === "prepare-fork-author-dependencies"
            ? (cause.cause ?? cause)
            : cause,
        remediation: causeRemediation(cause) ?? "Check that the source app is readable, then retry.",
      });
    }),
  );
  const findRule = (path: string) => {
    const direct = explicit(path, false);
    if (direct !== undefined) return direct;
    let ancestor = "";
    for (const name of path.split("/")) {
      ancestor = ancestor === "" ? name : `${ancestor}/${name}`;
      const alias = excludedAliases.get(ancestor);
      if (alias !== undefined) return alias;
    }
  };
  return { edges: prepared?.edges, copiedRelative: prepared?.copiedRelative, findRule, result };
});

export const materializeScratchConfig = Effect.fnUntraced(function* (
  request: {
    readonly admittedSource: AdmittedScratchConfigSource;
    readonly config: Parameters<typeof compileScratchConfig>[0];
    readonly destination: AbsolutePath;
    readonly policy: ForkPolicy;
    readonly excludes: readonly string[];
    readonly inputs: LandofileRuntimeInputs;
  },
  services: Parameters<typeof copyScratchFork>[2] & {
    readonly events: Pick<typeof EventService.Service, "publish">;
  },
) {
  const { admittedSource, config, destination, policy, excludes, inputs } = request;
  const { result } = yield* copyScratchFork(
    { appRoot: admittedSource.root },
    {
      root: destination,
      policy,
      excludes,
      omitLocalOverrides: true,
      admitted: undefined,
      verify: admittedSource.verify,
    },
    services,
  ).pipe(
    Effect.provideService(OperationDiscovery, {
      cwd: admittedSource.root,
      // The guarded transfer checks source ownership without looking for Landofiles.
      resolver: {
        resolve: async (cwd) =>
          cwd === admittedSource.root
            ? { kind: "found", cwd, directory: admittedSource.root }
            : { kind: "stopped", cwd, directory: cwd, reason: "excluded" },
      },
    }),
  );
  yield* publishCommandWarnings(scratchForkCopyWarnings(result), { events: services.events });
  return yield* compileScratchConfig(config, destination, inputs);
});

export const materializeScratchFork = Effect.fnUntraced(function* (
  request: {
    readonly source: Effect.Success<ReturnType<typeof selectLandofileRoot>>;
    readonly copy: Parameters<typeof copyScratchFork>[1];
    readonly inputs: LandofileRuntimeInputs;
  },
  services: Parameters<typeof copyScratchFork>[2] & {
    readonly events: Pick<typeof EventService.Service, "publish">;
  },
) {
  const { source, copy, inputs } = request;
  const sourceFiles = source.layers.flatMap(({ filePath }) => (filePath.endsWith(".ts") ? [filePath] : []));
  const runner = services.runner;
  const pins =
    sourceFiles.length === 0 || runner === undefined
      ? undefined
      : yield* Effect.tryPromise({
          try: () => Promise.all([pinProjectApprovalRoot(source.appRoot), pinProjectApprovalRoot(copy.root)]),
          catch: (cause) =>
            new ScratchAppError({
              operation: "materialize",
              message: "Unable to verify both roots for the copied TypeScript configuration.",
              remediation: "Check that the source and managed scratch workspace are readable.",
              cause,
            }),
        });
  const { edges, copiedRelative, findRule, result } = yield* copyScratchFork(source, copy, services);
  yield* publishCommandWarnings(scratchForkCopyWarnings(result), { events: services.events });
  const copied = yield* selectCopiedScratchRoot({
    source,
    appRoot: copy.root,
    inputs,
    omitLocalOverrides: copy.omitLocalOverrides,
  });
  // The copy sits in Lando's own folder, so an unnamed app keeps the name of the folder it came from.
  const folderName = yield* folderAppName(source.appRoot);
  const compileCopied = compileScratchForkRoot(copied, { ...inputs, folderName }, "publish").pipe(
    mapFailures((error) => explainExcludedForkInputs(error, copied.appRoot, findRule)),
  );
  const compile =
    pins === undefined || runner === undefined
      ? compileCopied
      : withScratchTypeScriptApproval(
          {
            sourceRoot: source.appRoot,
            copiedRoot: copied.appRoot,
            sourcePin: pins[0],
            copiedPin: pins[1],
            sourceFiles,
            ...(copiedRelative === undefined ? {} : { copiedRelative }),
            runner,
          },
          compileCopied,
        );
  if (edges === undefined) return yield* compile;
  const { withVerifiedAuthorEdges } = yield* Effect.promise(
    () => import("@lando/landofile/author-dependency-closure"),
  );
  const inCopy = (path: string) => join(copied.appRoot, relative(copy.root, path));
  const managedEdges = edges.map((edge) => ({
    ...edge,
    importer: inCopy(edge.importer),
    target: inCopy(edge.target),
  }));
  return yield* withVerifiedAuthorEdges(
    {
      root: copied.appRoot,
      edges: managedEdges,
      tsLayers: copied.layers.flatMap(({ filePath }) => (filePath.endsWith(".ts") ? [filePath] : [])),
    },
    compile,
  ).pipe(
    mapFailures((cause) =>
      cause instanceof ScratchAppError
        ? cause
        : new ScratchAppError({
            operation: "materialize",
            message: cause.message,
            remediation: cause.remediation,
            cause,
          }),
    ),
  );
});
