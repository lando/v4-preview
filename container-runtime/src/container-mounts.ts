import {
  type AppPlanBase,
  type BindMountPlan,
  type ServicePlan,
  duplicateMountTarget,
  fileSyncOwner,
  fileSyncVolumeName,
  landoNativeAppSlug,
} from "@lando/sdk/schema";
import { Result } from "effect";
import { requiresLongMountSyntax } from "./mount-syntax.ts";
import { preparedBindSource, preparedInlineSource } from "./private-file-mounts.ts";
import { ServiceLoweringError } from "./service-lowering-error.ts";

export const mountSuffix = (readOnly: boolean): string => (readOnly ? ":ro" : "");

/** The planner owns sync identities; renderers must never invent a replacement. */
export const acceleratedMountVolume = (
  plan: AppPlanBase,
  service: ServicePlan,
  mount: BindMountPlan,
): Result.Result<string, ServiceLoweringError> =>
  mount.mountKey === undefined
    ? Result.fail(
        new ServiceLoweringError({
          service: service.name,
          fragment: "mounts",
          field: `mounts.${mount.target}`,
          message: `Accelerated bind mount ${mount.target} has no mountKey.`,
          remediation:
            "Plan the app again with `lando start`; the planner assigns every accelerated mount its key.",
          details: { target: mount.target },
        }),
      )
    : Result.succeed(
        fileSyncVolumeName(
          // Kind comes from the plan (scratch stamp), never the session: a
          // syncOwner mount shares the owner's session, and a legacy session
          // kind must not pull a stamped scratch plan out of s--.
          landoNativeAppSlug({ slug: plan.name, extensions: plan.extensions }),
          fileSyncOwner(service.name, mount),
          mount.mountKey,
        ),
      );

type ContainerMountObject = {
  readonly Source: string;
  readonly Target: string;
  readonly ReadOnly: boolean;
} & (
  | { readonly Type: "bind"; readonly BindOptions: { readonly CreateMountpoint: boolean } }
  | { readonly Type: "volume"; readonly VolumeOptions?: { readonly Subpath: string } }
);

export interface ContainerMountIntent {
  readonly binds: ReadonlyArray<string>;
  readonly mounts: ReadonlyArray<ContainerMountObject>;
  readonly tmpfs: Readonly<Record<string, string>>;
}

/**
 * Where a bind's host source comes from. `prepared` reads the provider's staged copy of a
 * file-mode bind, an apply-time fact; `planned` keeps the plan's source, for lowering a plan
 * no provider has prepared.
 */
export type BindSources = "prepared" | "planned";

/** One traversal preserves the planner's shallow-to-deep order within each API field. */
export const containerMountIntent = (
  plan: AppPlanBase,
  service: ServicePlan,
  sources: BindSources = "prepared",
): Result.Result<ContainerMountIntent, ServiceLoweringError> =>
  Result.gen(function* () {
    const duplicate = duplicateMountTarget(service.mounts);
    if (duplicate !== undefined) {
      return yield* Result.fail(
        new ServiceLoweringError({
          service: service.name,
          fragment: "mounts",
          field: `mounts.${duplicate}`,
          message: `Container mounts repeat the target ${duplicate}.`,
          remediation: "Give each mount of the service its own container target.",
          details: { target: duplicate },
        }),
      );
    }
    const binds: string[] = [];
    const mounts: ContainerMountObject[] = [];
    const tmpfs: Record<string, string> = {};
    for (const mount of service.mounts) {
      switch (mount.type) {
        case "bind": {
          const accelerated = mount.realization === "accelerated";
          const source = accelerated
            ? yield* acceleratedMountVolume(plan, service, mount)
            : sources === "prepared"
              ? preparedBindSource(mount)
              : mount.source;
          const strict = !accelerated && mount.createHostPath === false;
          if (strict || requiresLongMountSyntax(mount.target, accelerated ? undefined : source)) {
            mounts.push({
              Source: source,
              Target: mount.target,
              ReadOnly: mount.readOnly,
              ...(accelerated
                ? { Type: "volume" }
                : { Type: "bind", BindOptions: { CreateMountpoint: !strict } }),
            });
          } else {
            binds.push(`${source}:${mount.target}${mountSuffix(mount.readOnly)}`);
          }
          break;
        }
        case "volume":
          if (mount.subpath !== undefined || requiresLongMountSyntax(mount.target)) {
            mounts.push({
              Type: "volume",
              Source: mount.store,
              Target: mount.target,
              ReadOnly: mount.readOnly,
              ...(mount.subpath === undefined ? {} : { VolumeOptions: { Subpath: mount.subpath } }),
            });
          } else {
            binds.push(`${mount.store}:${mount.target}${mountSuffix(mount.readOnly)}`);
          }
          break;
        case "tmpfs":
          tmpfs[mount.target] = [mount.readOnly ? "ro" : undefined, mount.options].filter(Boolean).join(",");
          break;
        case "inline":
          // The private copy exists only once a provider has prepared it, so a planned lowering skips it.
          if (sources === "prepared")
            mounts.push({
              Type: "bind",
              Source: preparedInlineSource(mount),
              Target: mount.target,
              ReadOnly: true,
              BindOptions: { CreateMountpoint: false },
            });
          break;
        default:
          mount satisfies never;
      }
    }
    return { binds, mounts, tmpfs };
  });

export const bindMountStrings = (
  plan: AppPlanBase,
  service: ServicePlan,
): Result.Result<ReadonlyArray<string>, ServiceLoweringError> =>
  Result.map(containerMountIntent(plan, service), ({ binds }) => binds);
