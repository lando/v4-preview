import { HELPER_SOURCE_LABEL } from "./labels.ts";

/** The container facts the helper-mount proof reads from one inspection. */
export interface InspectedHelperContainer {
  readonly mounts: ReadonlyArray<{
    readonly Type?: string;
    readonly Source?: string;
    readonly Destination: string;
    readonly RW?: boolean;
  }>;
  readonly labels: Readonly<Record<string, string>>;
}

/**
 * Whether the inspected container holds exactly the read-only helper directory bind Lando asked for.
 *
 * A proxy such as Docker Desktop's rewrites the bind source it reports (`/run/desktop/mnt/host/wsl/…`)
 * and can rewrite it in the create config too, so a rewritten source is proven by the source Lando
 * recorded on the container at create. That label only stands in for the source of a mount the engine
 * reports as a bind: a volume, a writable mount, or a second mount at the target is refused.
 */
export const hasContainerHelperMount = (
  container: InspectedHelperContainer,
  delivery: { readonly source: string; readonly target: string },
): boolean => {
  const atTarget = container.mounts.filter((mount) => mount.Destination === delivery.target);
  const [mount] = atTarget;
  if (mount === undefined || atTarget.length > 1) return false;
  if (mount.RW !== false) return false;
  if (mount.Type !== undefined && mount.Type !== "bind") return false;
  if (mount.Source === delivery.source) return true;
  return mount.Type === "bind" && container.labels[HELPER_SOURCE_LABEL] === delivery.source;
};
