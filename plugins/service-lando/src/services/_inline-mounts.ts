import { PortablePath, mountTargetCovers } from "@lando/sdk/schema";
import type { ServiceFeatureContext } from "@lando/sdk/services";

/** One read-only file a service feature delivers as an inline mount. */
export interface InlineFileMount {
  readonly target: string;
  readonly content: string;
}

/**
 * Add read-only inline mounts for Lando-owned configuration files.
 *
 * An authored mount at the target or an ancestor owns that path, so Lando's
 * mount is skipped rather than duplicating it or creating a mountpoint inside
 * the author's host directory; generated commands keep naming the same path.
 * The container runtime creates any missing parent directories and the file
 * mountpoint in the root filesystem, including when it is mounted read-only,
 * so the service still runs its stock image.
 */
export const addInlineFileMounts = (
  ctx: Pick<ServiceFeatureContext, "addMount" | "authoredMounts" | "normalizedConfig">,
  files: ReadonlyArray<InlineFileMount>,
): ReadonlyArray<string> => {
  const appMount = ctx.normalizedConfig.appMount;
  const appMountTarget =
    appMount !== undefined && appMount !== false && typeof appMount === "object"
      ? appMount.target
      : undefined;
  const added: string[] = [];
  for (const file of files) {
    if (
      ctx.authoredMounts.some((mount) => mountTargetCovers(mount.target, file.target)) ||
      (appMountTarget !== undefined && mountTargetCovers(appMountTarget, file.target))
    )
      continue;
    ctx.addMount({
      type: "inline",
      target: PortablePath.make(file.target),
      content: file.content,
      mode: 0o444,
      readOnly: true,
    });
    added.push(file.target);
  }
  return added;
};
