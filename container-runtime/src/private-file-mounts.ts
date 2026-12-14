import { readFileSync } from "node:fs";
import { sha256Hex } from "@lando/sdk/digest";
import { ServiceStartError } from "@lando/sdk/errors";
import type { AppPlanBase, BindMountPlan, InlineMountPlan, MountPlan, ServicePlan } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { ContainerPlanError } from "./container-plan-error.ts";
import type { ProviderErrorContext } from "./engine-api.ts";
import { publishPrivateCopy } from "./private-copy-store.ts";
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
  root: string | undefined,
): Promise<BindMountPlan | InlineMountPlan> => {
  if (root === undefined)
    throw new ContainerPlanError("Private file mounts require PathsService or a Lando user-data root.");
  switch (request.kind) {
    case "file-mode": {
      const copy = await publishPrivateCopy(root, {
        contents: await Bun.file(request.mount.source).bytes(),
        mode: request.mode,
      });
      const realized = { ...request.mount, source: copy.source };
      preparedIdentities.set(realized, { source: request.mount.source, digest: copy.digest });
      return realized;
    }
    case "inline": {
      const copy = await publishPrivateCopy(root, {
        contents: new TextEncoder().encode(request.mount.content),
        mode: request.mount.mode,
      });
      const realized = { ...request.mount };
      preparedInlineSources.set(realized, copy.source);
      return realized;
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

/** Publish new content-addressed files, never mutate a file a container might bind. */
export const preparePrivateFileMounts = Effect.fn("RuntimeProvider.preparePrivateFileMounts")(function* (
  plan: AppPlanBase,
  ctx: ProviderErrorContext,
  userDataRoot?: string,
) {
  if (
    !Object.values(plan.services).some((service) =>
      service.mounts.some((mount) => privateCopyRequest(mount) !== undefined),
    )
  )
    return plan;
  const paths = yield* Effect.serviceOption(PathsService);
  const root =
    userDataRoot ?? (Option.isSome(paths) ? paths.value.roots.userDataRoot : ctx.env.LANDO_USER_DATA_ROOT);
  const services: Record<string, ServicePlan> = {};
  for (const [name, service] of Object.entries(plan.services)) {
    const mounts: MountPlan[] = [];
    for (const mount of service.mounts) {
      const request = privateCopyRequest(mount);
      if (request === undefined) {
        mounts.push(mount);
        continue;
      }
      mounts.push(
        yield* Effect.tryPromise({
          try: () => realizePrivateCopy(request, root),
          catch: (cause) => prepareFailure(ctx, service, request, cause),
        }),
      );
    }
    services[name] = { ...service, mounts };
  }
  return { ...plan, services };
});
