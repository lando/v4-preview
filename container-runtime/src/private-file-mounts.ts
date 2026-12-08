import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { ServiceStartError } from "@lando/sdk/errors";
import type { AppPlan, BindMountPlan, InlineMountPlan, MountPlan, ServicePlan } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { ContainerPlanError } from "./container-plan-error.ts";
import type { ProviderErrorContext } from "./engine-api.ts";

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

export const fileModeMountIdentity = (mount: BindMountPlan): FileIdentity | undefined => {
  if (mount.fileMode === undefined) return undefined;
  const prepared = preparedIdentities.get(mount);
  if (prepared !== undefined) return prepared;
  try {
    return { source: mount.source, digest: sha256Hex(readFileSync(mount.source)) };
  } catch (cause) {
    throw new ContainerPlanError("Cannot read file-mode bind source.", {
      source: mount.source,
      target: mount.target,
      cause,
    });
  }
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

const errorCode = (cause: unknown): unknown =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

// Windows only maps the owner write bit onto the read-only attribute.
const modeMatches = (actual: number, expected: number): boolean =>
  process.platform === "win32" ? (actual & 0o200) === (expected & 0o200) : (actual & 0o7777) === expected;

type PublishedCopy = "intact" | "missing" | "damaged";

const statIfPresent = (path: string) =>
  stat(path).catch((cause: unknown) => {
    if (errorCode(cause) === "ENOENT" || errorCode(cause) === "ENOTDIR") return undefined;
    throw cause;
  });

const inspectCopy = async (
  published: string,
  source: string,
  expected: { readonly digest: string; readonly mode: number },
): Promise<PublishedCopy> => {
  if ((await statIfPresent(published)) === undefined) return "missing";
  const info = await statIfPresent(source);
  return info?.isFile() === true &&
    modeMatches(info.mode, expected.mode) &&
    sha256Hex(await Bun.file(source).bytes()) === expected.digest
    ? "intact"
    : "damaged";
};

/**
 * Publish `contents` as `<root>/file-mode-mounts/<digest>-<mode>/<digest>-<mode>`.
 * A published copy is never mutated, because a running container may bind it:
 * an existing copy is reused only after its digest and mode check out, and a
 * damaged one is moved aside and replaced by a freshly staged directory.
 */
const publishPrivateCopy = async (root: string, contents: Uint8Array, mode: number) => {
  const digest = sha256Hex(contents);
  const directory = join(root, "file-mode-mounts");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const key = `${digest}-${mode.toString(8)}`;
  const published = join(directory, key);
  const source = join(published, key);
  const existing = await inspectCopy(published, source, { digest, mode });
  if (existing === "intact") return { source, digest };
  const staging = join(directory, `.${key}.${crypto.randomUUID()}`);
  const stale = join(directory, `.${key}.stale.${crypto.randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    const temporary = join(staging, key);
    await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    await chmod(temporary, mode);
    if (existing === "damaged")
      await rename(published, stale).catch((cause: unknown) => {
        if (errorCode(cause) !== "ENOENT") throw cause;
      });
    await rename(staging, published).catch((cause: unknown) => {
      // A concurrent preparation published the same key first.
      if (errorCode(cause) !== "EEXIST" && errorCode(cause) !== "ENOTEMPTY") throw cause;
    });
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(stale, { recursive: true, force: true });
  }
  return { source, digest };
};

const realizePrivateCopy = async (
  request: PrivateCopyRequest,
  root: string | undefined,
): Promise<BindMountPlan | InlineMountPlan> => {
  if (root === undefined)
    throw new ContainerPlanError("Private file mounts require PathsService or a Lando user-data root.");
  switch (request.kind) {
    case "file-mode": {
      const copy = await publishPrivateCopy(root, await Bun.file(request.mount.source).bytes(), request.mode);
      const realized = { ...request.mount, source: copy.source };
      preparedIdentities.set(realized, { source: request.mount.source, digest: copy.digest });
      return realized;
    }
    case "inline": {
      const copy = await publishPrivateCopy(
        root,
        new TextEncoder().encode(request.mount.content),
        request.mount.mode,
      );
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
  plan: AppPlan,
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
