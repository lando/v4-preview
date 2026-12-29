import { readFileSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { privateMountsContainerDir, privateMountsDir, privateMountsEphemeralDir } from "@lando/paths";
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
import { Effect, Option, Predicate, Result } from "effect";
import { serviceContainerName } from "./container-name.ts";
import { ContainerPlanError } from "./container-plan-error.ts";
import type { EngineDialect } from "./dialect.ts";
import type { ProviderErrorContext } from "./engine-api.ts";
import { inlineSeccompProfile } from "./podman/seccomp.ts";
import { pruneContainerPrivateCopies, publishPrivateCopy } from "./private-copy-store.ts";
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

/** Keyed by the service's Compose settings, which later copies of the service keep. */
const preparedProfiles = new WeakMap<object, ReadonlyMap<string, string>>();

/** The private copy Podman reads a seccomp profile from; its API takes a path and no profile text. */
export const preparedSeccompProfile = (service: Pick<ServicePlan, "extensions">, profile: string): string => {
  const { compose } = service.extensions;
  const source = Predicate.isObject(compose) ? preparedProfiles.get(compose)?.get(profile) : undefined;
  if (source === undefined)
    throw new ContainerPlanError("Seccomp profiles require provider preparation before rendering.", {});
  return source;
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
type MountCopyRequest =
  | { readonly kind: "file-mode"; readonly mount: BindMountPlan; readonly mode: number }
  | { readonly kind: "inline"; readonly mount: InlineMountPlan };
type PrivateCopyRequest = MountCopyRequest | { readonly kind: "seccomp"; readonly profile: string };

const mountCopyRequest = (mount: MountPlan): MountCopyRequest | undefined => {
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

const seccompProfiles = (service: ServicePlan, engine: EngineDialect | undefined): readonly string[] => {
  const { compose } = service.extensions;
  if (engine !== "libpod" || !Predicate.isObject(compose) || !Array.isArray(compose.security_opt)) return [];
  return compose.security_opt.flatMap((option) => inlineSeccompProfile(option) ?? []);
};

const realizeMountCopy = async (
  request: MountCopyRequest,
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
  const base = { providerId: ctx.providerId, operation: "bringUp.mounts", service: service.name, cause };
  switch (request.kind) {
    case "file-mode":
      return new ServiceStartError({
        ...base,
        message: `Cannot prepare file-mode bind for service ${service.name}, target ${request.mount.target}, source ${request.mount.source}.`,
        details: { service: service.name, target: request.mount.target, source: request.mount.source },
        remediation:
          "Ensure the source is a readable file and the Lando user-data directory is writable, then retry.",
      });
    case "inline":
      return new ServiceStartError({
        ...base,
        message: `Cannot prepare inline file for service ${service.name}, target ${request.mount.target}.`,
        details: { service: service.name, target: request.mount.target },
        remediation: "Ensure the Lando user-data directory is writable, then retry.",
      });
    case "seccomp":
      return new ServiceStartError({
        ...base,
        message: `Cannot prepare the seccomp profile of service ${service.name}.`,
        details: { service: service.name },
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
    await pruneContainerPrivateCopies(directory, new Set());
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

const firstPrivateCopy = (services: Iterable<ServicePlan>, engine: EngineDialect | undefined) => {
  for (const service of services) {
    for (const mount of service.mounts) {
      const request = mountCopyRequest(mount);
      if (request !== undefined) return { service, request };
    }
    const [profile] = seccompProfiles(service, engine);
    if (profile !== undefined) return { service, request: { kind: "seccomp" as const, profile } };
  }
  return undefined;
};

/** Every user the engine may run as has to read a profile, and the directory above it is private. */
const SECCOMP_PROFILE_MODE = 0o444;

/** Publish one service's private copies into `directory` and bind the service to them. */
const publishServiceCopies = Effect.fnUntraced(function* (
  ctx: ProviderErrorContext,
  service: ServicePlan,
  directory: string,
  engine: EngineDialect | undefined,
) {
  const keys = new Set<string>();
  const publish = <A extends { readonly key: string }>(request: PrivateCopyRequest, copy: () => Promise<A>) =>
    Effect.tryPromise({ try: copy, catch: (cause) => prepareFailure(ctx, service, request, cause) }).pipe(
      Effect.uninterruptible,
      Effect.tap(({ key }) => Effect.sync(() => keys.add(key))),
    );
  const mounts: MountPlan[] = [];
  for (const mount of service.mounts) {
    const request = mountCopyRequest(mount);
    mounts.push(
      request === undefined
        ? mount
        : (yield* publish(request, () => realizeMountCopy(request, directory))).mount,
    );
  }
  const profiles = seccompProfiles(service, engine);
  if (profiles.length === 0) return { service: { ...service, mounts }, keys };
  const sources = new Map<string, string>();
  for (const profile of profiles) {
    const { source } = yield* publish({ kind: "seccomp", profile }, () =>
      publishPrivateCopy(directory, {
        contents: new TextEncoder().encode(profile),
        mode: SECCOMP_PROFILE_MODE,
      }),
    );
    sources.set(profile, source);
  }
  const compose = { ...Object(service.extensions.compose) };
  preparedProfiles.set(compose, sources);
  return { service: { ...service, mounts, extensions: { ...service.extensions, compose } }, keys };
});

/**
 * Publish each service's private copies. `engine` is given when they are for creating containers, which
 * takes copies of settings as well as of mounts. `pruneUnused` drops the copies this plan no longer uses; run
 * it only after the plan's containers are created or confirmed current. It never fails.
 */
export const preparePrivateFileMounts = Effect.fn("RuntimeProvider.preparePrivateFileMounts")(function* (
  plan: AppPlanBase,
  ctx: ProviderErrorContext,
  userDataRoot?: string,
  engine?: EngineDialect,
) {
  const configuredRoot = yield* configuredUserDataRoot(ctx, userDataRoot);
  const ownerKey = planAppIdentity(plan).ownerKey;
  const containerDirectory = (root: string, service: ServicePlan) =>
    privateMountsContainerDir(root, ownerKey, ctx.providerId, serviceContainerName(plan, service.name));
  const first = firstPrivateCopy(Object.values(plan.services), engine);
  const services: Record<string, ServicePlan> = {};
  const usedKeys = new Map<string, ReadonlySet<string>>();
  if (first !== undefined) {
    const root = yield* requirePrivateMountsRoot(ctx, first.service, first.request, configuredRoot);
    for (const [name, service] of Object.entries(plan.services)) {
      const published = yield* publishServiceCopies(ctx, service, containerDirectory(root, service), engine);
      services[name] = published.service;
      usedKeys.set(service.name, published.keys);
    }
  }
  const pruneUnused =
    configuredRoot === undefined
      ? Effect.void
      : Effect.forEach(
          Object.values(plan.services),
          (service) =>
            Effect.promise(() =>
              pruneContainerPrivateCopies(
                containerDirectory(configuredRoot, service),
                usedKeys.get(service.name) ?? new Set(),
              ),
            ),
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
)(function* (
  plan: AppPlanBase,
  serviceName: ServiceName,
  ctx: ProviderErrorContext,
  userDataRoot?: string,
  engine?: EngineDialect,
) {
  const service = plan.services[serviceName];
  if (service === undefined) return plan;
  const first = firstPrivateCopy([service], engine);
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
  const published = yield* publishServiceCopies(ctx, service, directory, engine);
  return { ...plan, services: { ...plan.services, [serviceName]: published.service } };
});
