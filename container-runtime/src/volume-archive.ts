import {
  VOLUME_SEED_REFUSED_EXIT,
  ownsSeedStage,
  publishFunction,
  requireEmptySeedRoot,
  scaffolding,
} from "./volume-archive-publication.ts";
import { reservedPatterns } from "./volume-archive-reserved.ts";

/** Mount target every data helper uses for the volume it archives or restores. */
export const VOLUME_ARCHIVE_MOUNT = "/lando-data";

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** `tar` excludes for the reserved root entries. */
const reservedTarExcludes = reservedPatterns
  .map((pattern) => `--exclude=${shellQuote(`./${pattern}`)}`)
  .join(" ");

/** Exit code of a helper that found a committed swap it must not finish under a running container. */
export const VOLUME_ARCHIVE_SWAP_HELD_EXIT = 86;

export interface VolumeArchiveUse {
  /** Another container may be running on the volume, so nothing it can see may change. */
  readonly inUse?: boolean;
}

/**
 * Settles leftovers before a helper reads or stages. With the volume in use, only staging that never
 * committed is removed; every committed swap keeps its replaced directory until disposal.
 */
const settleLeftovers = ({ inUse = false }: VolumeArchiveUse, beforeRefusal = ""): string =>
  inUse
    ? `for entry in .lando-replaced-*; do
  if [ -d "$entry" ]; then ${beforeRefusal}exit ${VOLUME_ARCHIVE_SWAP_HELD_EXIT}; fi
done
rm -rf .lando-import-*`
    : `${scaffolding}
reconcile_volume`;

const VOLUME_ARCHIVE_RECONCILE_VERDICT_PREFIX = "lando-volume-reconcile:";

const reconcileVerdicts = ["finished-swap", "discarded-staging", "nothing-to-do"] as const;
export type VolumeArchiveReconcileVerdict = (typeof reconcileVerdicts)[number];

export const parseVolumeArchiveReconcileVerdict = (
  stdout: string,
): VolumeArchiveReconcileVerdict | undefined => {
  const line = stdout.trim();
  return reconcileVerdicts.find((verdict) => line === `${VOLUME_ARCHIVE_RECONCILE_VERDICT_PREFIX}${verdict}`);
};

/** Reconcile leftovers in the current volume root and emit the verdict line on stdout. */
export const volumeArchiveReconcileScript = (): string => `set -e
${scaffolding}
reconcile_volume
printf '%s%s\\n' ${shellQuote(VOLUME_ARCHIVE_RECONCILE_VERDICT_PREFIX)} "$reconcile_verdict"`;

/** One reconciliation helper command for a mounted volume root. */
export const volumeArchiveReconcileCommand = (): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:reconcile
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${volumeArchiveReconcileScript()}`,
];

/** Where one import builds the volume's new contents, relative to the volume root. */
export const volumeStagingDirectory = (id: string): string => `.lando-import-${id}`;

type StagingUse = VolumeArchiveUse & { readonly seed?: boolean };

/** A Lando-created seed volume has label-based identity, not an adopted volume's witness. */
const createStagingScript = (id: string, use: StagingUse, beforeRefusal = ""): string => {
  const prepare = use.seed
    ? use.inUse
      ? `${beforeRefusal}exit ${VOLUME_SEED_REFUSED_EXIT}`
      : requireEmptySeedRoot(false, beforeRefusal)
    : settleLeftovers(use, beforeRefusal);
  return `${prepare}
stage="${volumeStagingDirectory(id)}"
mkdir "$stage" || return 1
${use.seed ? `mkdir "$stage/.lando-installing-${id}"` : ""}
chown "$(stat -c '%u:%g' .)" "$stage" || return 1
chmod "$(stat -c '%a' .)" "$stage" || return 1`;
};

/**
 * Reconcile leftovers, create staging, and stream the archive from stdin into it. A refusal drains
 * stdin first, so the engine reports the exit code instead of a broken attach.
 */
export const volumeArchiveExtractCommand = (id: string, use: StagingUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:extract
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${createStagingScript(id, use, "cat >/dev/null; ")}
exec tar -xpf - --numeric-owner -C "$stage"`,
];

/** Reconcile leftovers and create an empty staging directory for the caller to fill. */
export const volumeArchiveStageCommand = (id: string, use: StagingUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:stage
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${createStagingScript(id, use)}`,
];

/** Publication body for a prepared staging directory; callers run it with cwd at the volume root. */
export const volumeArchivePublishScript = (id: string, seed = false): string =>
  `set -e
${publishFunction}
publish_volume ${shellQuote(id)}${seed ? " seed" : ""}`;

/** One uninterruptible publication run for a prepared staging directory. */
export const volumeArchivePublishCommand = (id: string, seed = false): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:publish
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${volumeArchivePublishScript(id, seed)}`,
];

/**
 * Remove the replaced copy after a successful publication, then flush. The caller clears
 * its publication record once this succeeds, so no marker may return after a power loss.
 */
export const volumeArchiveDisposeCommand = (id: string): readonly string[] => [
  "sh",
  "-c",
  `# lando-volume-helper:dispose
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)} && rm -rf ${shellQuote(`.lando-replaced-${id}`)} && sync`,
];

/**
 * Remove only a staging directory that belongs to this transaction. Refuse once the
 * commit point was crossed: an incomplete publication stays recoverable. Used as a
 * best-effort finalizer; reconciliation removes strangers' leftovers later.
 */
export const volumeArchiveDiscardStagingCommand = (id: string, seed = false): readonly string[] => [
  "sh",
  "-c",
  `# lando-volume-helper:discard
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)} || exit 1
${seed ? `${ownsSeedStage}\nowns_seed_stage ${shellQuote(id)} || exit 0` : ""}
if [ -d ${shellQuote(`.lando-replaced-${id}`)} ] || [ -e ${shellQuote(`.lando-installing-${id}`)} ]; then exit 0; fi
rm -rf ${shellQuote(`.lando-import-${id}`)}`,
];

/** Reconcile, then stream the volume as an uncompressed tar excluding reserved entries. */
export const volumeArchiveExportCommand = (use: VolumeArchiveUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:export
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${settleLeftovers(use)}
exec tar -cf - --numeric-owner ${reservedTarExcludes} .`,
];

/**
 * Reconcile, then capture the volume into the container's own `/snapshot` directory
 * with a tar pipe so hardlinks across entries and the root's owner and mode survive.
 * Busybox tar skips sockets on both capture and extraction.
 */
export const volumeSnapshotCaptureCommand = (use: VolumeArchiveUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
set -o pipefail
# lando-volume-helper:snapshot-capture
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${settleLeftovers(use)}
rm -rf /snapshot
mkdir -p /snapshot
tar -cf - --numeric-owner ${reservedTarExcludes} . | tar -xpf - --numeric-owner -C /snapshot`,
];

/** Reconcile the target, stage the snapshot image's `/snapshot` inside the volume. */
export const volumeSnapshotExtractCommand = (id: string, use: StagingUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
set -o pipefail
# lando-volume-helper:snapshot-extract
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${createStagingScript(id, use)}
tar -cf - -C /snapshot --numeric-owner . | tar -xpf - --numeric-owner -C "$stage"`,
];

/** What one helper argv does, shared with provider fakes and tests. */
export type VolumeArchiveHelperCall =
  | { readonly kind: "export" | "snapshot-capture" | "reconcile" | "unknown" }
  | {
      readonly kind: "extract" | "stage" | "snapshot-extract" | "publish" | "dispose" | "discard";
      readonly id: string;
    };

/** Classify a volume-archive helper argv without retyping any script text at call sites. */
export const classifyVolumeArchiveCommand = (command: ReadonlyArray<string>): VolumeArchiveHelperCall => {
  const script = command[0] === "sh" && command[1] === "-c" ? command[2] : undefined;
  if (script === undefined) return { kind: "unknown" };
  const kind = script.match(/# lando-volume-helper:([a-z-]+)/u)?.[1];
  if (kind === "export" || kind === "snapshot-capture" || kind === "reconcile") return { kind };
  if (
    kind !== "extract" &&
    kind !== "stage" &&
    kind !== "snapshot-extract" &&
    kind !== "publish" &&
    kind !== "dispose" &&
    kind !== "discard"
  ) {
    return { kind: "unknown" };
  }
  const id =
    script.match(/\.lando-(?:import|replaced|installing)-([0-9a-f-]{36})/u)?.[1] ??
    script.match(/publish_volume '([0-9a-f-]{36})'/u)?.[1];
  return id === undefined ? { kind: "unknown" } : { kind, id };
};
