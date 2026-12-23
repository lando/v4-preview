import { readFileSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { privateMountsDir, privateMountsEphemeralDir, privateMountsServiceDir } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ServiceStartError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type BindMountPlan,
  type InlineMountPlan,
  type MountPlan,
  type ServiceName,
  type ServicePlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { ContainerPlanError } from "./container-plan-error.ts";
import type { ProviderErrorContext } from "./engine-api.ts";
import { pruneServicePrivateCopies, publishPrivateCopy } from "./private-copy-store.ts";
import { ServiceLoweringError } from "./service-lowering-error.ts";

type FileIdentity = { readonly source: string; readonly digest: string };

// Prepared mounts are transient create inputs, never persisted in an applied plan.
const preparedIdentities = new WeakMap<BindMountPlan, FileIdentity>();
const preparedInlineSources = new WeakMap<InlineMountPlan, string>();

export const preparedBindSource = (mount: BindMountPlan): string => {
  if (mount.fileMode !== undefined && !preparedIdentities.has(mount)) {
    throw new ContainerPlanError("File-mode binds require provider preparation before rendering.", {
      source: mount.source,
      target: mount.target,
    });
  }
  return mount.source;
};

/** The private copy a provider binds for an inline mount; never the content itself. */
export const preparedInlineSource = (mount: InlineMountPlan): string => {
  const source = preparedInlineSources.get(mount);
  if (source === undefined) {
    throw new ContainerPlanError("Inline mounts require provider preparation before rendering.", {
      target: mount.target,
    });
  }
  return source;
};

/** Content identity of an inline mount, derived from the plan alone. */
export const inlineMountDigest = (mount: InlineMountPlan): string => sha256Hex(mount.content);

export const fileModeMountIdentity = (
  service: Pick<ServicePlan, "name">,
  mount: BindMountPlan,
): Result.Result<FileIdentity | undefined, ServiceLoweringError> => {
  if (mount.fileMode === undefined) return Result.succeed(undefined);
  const prepared = preparedIdentities.get(mount);
  if (prepared !== undefined) return Result.succeed(prepared);
  return Result.try({
    try: () => ({ source: mount.source, digest: sha256Hex(readFileSync(mount.source)) }),
    catch: (cause) =>
      new ServiceLoweringError({
        service: service.name,
        fragment: "mounts",
        field: `mounts.${mount.target}`,
        message: `Cannot read the file-mode bind source for ${mount.target}.`,
        remediation: "Make sure the bind source file exists and is readable, then retry.",
        details: { source: mount.source, target: mount.target, cause },
      }),
  });
};

/** What a mount needs published, or undefined when the provider binds it as planned. */
type PrivateCopyRequest =
  | { readonly kind: "file-mode"; readonly mount: BindMountPlan; readonly mode: number }
  | { readonly kind: "inline"; readonly mount: InlineMountPlan };

const privateCopyRequest = (mount: MountPlan): PrivateCopyRequest | undefined => {
  switch (mount.type) {
    case "bind":
      return mount.fileMode === undefined ? undefined : { kind: "file-mode", mount, mode: mount.fileMode };
    case "inline":
      return { kind: "inline", mount };
    case "volume":
    case "tmpfs":
      return undefined;
    default:
      return mount satisfies never;
  }
};

const realizePrivateCopy = async (
  request: PrivateCopyRequest,
  directory: string,
): Promise<{ readonly mount: BindMountPlan | InlineMountPlan; readonly key: string }> => {
  switch (request.kind) {
    case "file-mode": {
      const copy = await publishPrivateCopy(directory, {
        contents: await Bun.file(request.mount.source).bytes(),
        mode: request.mode,
      });
      const realized = { ...request.mount, source: copy.source };
      preparedIdentities.set(realized, { source: request.mount.source, digest: copy.digest });
      return { mount: realized, key: copy.key };
    }
    case "inline": {
      const copy = await publishPrivateCopy(directory, {
        contents: new TextEncoder().encode(request.mount.content),
        mode: request.mount.mode,
      });
      const realized = { ...request.mount };
      preparedInlineSources.set(realized, copy.source);
      return { mount: realized, key: copy.key };
    }
    default:
      return request satisfies never;
  }
};

// Inline content may be sensitive, so its failure names the target only.
const prepareFailure = (
  ctx: ProviderErrorContext,
  service: ServicePlan,
  request: PrivateCopyRequest,
  cause: unknown,
): ServiceStartError => {
  const { mount } = request;
  const base = { providerId: ctx.providerId, operation: "bringUp.mounts", service: service.name, cause };
  switch (request.kind) {
    case "file-mode":
      return new ServiceStartError({
        ...base,
        message: `Cannot prepare file-mode bind for service ${service.name}, target ${mount.target}, source ${request.mount.source}.`,
        details: { service: service.name, target: mount.target, source: request.mount.source },
        remediation:
          "Ensure the source is a readable file and the Lando user-data directory is writable, then retry.",
      });
    case "inline":
      return new ServiceStartError({
        ...base,
        message: `Cannot prepare inline file for service ${service.name}, target ${mount.target}.`,
        details: { service: service.name, target: mount.target },
        remediation: "Ensure the Lando user-data directory is writable, then retry.",
      });
    default:
      return request satisfies never;
  }
};

const ensurePrivateMountsRoot = async (root: string): Promise<void> => {
  const base = privateMountsDir(root);
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o700);
};

/** Windows refuses to unlink read-only copies, so pruning clears that attribute on each one first. */
const removeDirectoryBestEffort = (directory: string): Effect.Effect<void> =>
  Effect.promise(async () => {
    await pruneServicePrivateCopies(directory, new Set());
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  });

const configuredUserDataRoot = Effect.fnUntraced(function* (
  ctx: ProviderErrorContext,
  userDataRoot?: string,
) {
  const paths = yield* Effect.serviceOption(PathsService);
  return (
    userDataRoot ?? (Option.isSome(paths) ? paths.value.roots.userDataRoot : ctx.env.LANDO_USER_DATA_ROOT)
  );
});

const requirePrivateMountsRoot = Effect.fnUntraced(function* (
  ctx: ProviderErrorContext,
  service: ServicePlan,
  request: PrivateCopyRequest,
  root: string | undefined,
) {
  if (root === undefined) {
    return yield* prepareFailure(
      ctx,
      service,
      request,
      new ContainerPlanError("Private file mounts need a Lando user-data directory."),
    );
  }
  yield* Effect.tryPromise({
    try: () => ensurePrivateMountsRoot(root),
    catch: (cause) => prepareFailure(ctx, service, request, cause),
  });
  return root;
});

const firstPrivateCopy = (services: Iterable<ServicePlan>) => {
  for (const service of services) {
    for (const mount of service.mounts) {
      const request = privateCopyRequest(mount);
      if (request !== undefined) return { service, request };
    }
  }
  return undefined;
};

/** Publish one service's private copies into `directory` and bind the service to them. */
const publishServiceMounts = Effect.fnUntraced(function* (
  ctx: ProviderErrorContext,
  service: ServicePlan,
  directory: string,
) {
  const keys = new Set<string>();
  const mounts: MountPlan[] = [];
  for (const mount of service.mounts) {
    const request = privateCopyRequest(mount);
    if (request === undefined) {
      mounts.push(mount);
      continue;
    }
    const realized = yield* Effect.tryPromise({
      try: () => realizePrivateCopy(request, directory),
      catch: (cause) => prepareFailure(ctx, service, request, cause),
    }).pipe(Effect.uninterruptible);
    keys.add(realized.key);
    mounts.push(realized.mount);
  }
  return { service: { ...service, mounts }, keys };
});

/** Host bind sources each service's container had before this apply, by service name. */
export type PredecessorBinds = ReadonlyMap<string, readonly string[]>;

/**
 * Publish each service's private copies. `pruneUnused` drops the copies this plan no longer uses; run
 * it only after the plan's containers are created or confirmed current. It never fails.
 */
export const preparePrivateFileMounts = Effect.fn("RuntimeProvider.preparePrivateFileMounts")(function* (
  plan: AppPlanBase,
  ctx: ProviderErrorContext,
  userDataRoot?: string,
) {
  const configuredRoot = yield* configuredUserDataRoot(ctx, userDataRoot);
  const ownerKey = planAppIdentity(plan).ownerKey;
  const serviceDirectory = (root: string, service: ServicePlan) =>
    privateMountsServiceDir(root, ownerKey, ctx.providerId, service.name);
  const first = firstPrivateCopy(Object.values(plan.services));
  const services: Record<string, ServicePlan> = {};
  const usedKeys = new Map<string, ReadonlySet<string>>();
  if (first !== undefined) {
    const root = yield* requirePrivateMountsRoot(ctx, first.service, first.request, configuredRoot);
    for (const [name, service] of Object.entries(plan.services)) {
      const published = yield* publishServiceMounts(ctx, service, serviceDirectory(root, service));
      services[name] = published.service;
      usedKeys.set(service.name, published.keys);
    }
  }
  const pruneUnused = (predecessors: PredecessorBinds): Effect.Effect<void> =>
    Effect.forEach(
      Object.values(plan.services),
      (service) => {
        if (configuredRoot === undefined) return Effect.void;
        const directory = serviceDirectory(configuredRoot, service);
        // An app without private copies touches the disk only if a container it replaced had one.
        const needed =
          first !== undefined ||
          predecessors.get(service.name)?.some((source) => dirname(source) === directory) === true;
        return needed
          ? Effect.promise(() =>
              pruneServicePrivateCopies(directory, usedKeys.get(service.name) ?? new Set()),
            )
          : Effect.void;
      },
      { discard: true },
    );
  return { plan: first === undefined ? plan : { ...plan, services }, pruneUnused };
});

/**
 * Publish only the target service's private copies for a one-off run. They live in a directory of
 * their own until the scope closes, because a one-off run may not hold the app lock an apply prunes
 * under.
 */
export const prepareEphemeralPrivateFileMounts = Effect.fn(
  "RuntimeProvider.prepareEphemeralPrivateFileMounts",
)(function* (plan: AppPlanBase, serviceName: ServiceName, ctx: ProviderErrorContext, userDataRoot?: string) {
  const service = plan.services[serviceName];
  if (service === undefined) return plan;
  const first = firstPrivateCopy([service]);
  if (first === undefined) return plan;
  const root = yield* requirePrivateMountsRoot(
    ctx,
    service,
    first.request,
    yield* configuredUserDataRoot(ctx, userDataRoot),
  );
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() =>
      privateMountsEphemeralDir(
        root,
        planAppIdentity(plan).ownerKey,
        ctx.providerId,
        crypto.randomUUID().replaceAll("-", "").slice(0, 16),
      ),
    ),
    removeDirectoryBestEffort,
  );
  const published = yield* publishServiceMounts(ctx, service, directory);
  return { ...plan, services: { ...plan.services, [serviceName]: published.service } };
});
