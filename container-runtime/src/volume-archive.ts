import { reservedVolumeEntries } from "./volume-archive-reserved.ts";

/** Mount target every data helper uses for the volume it archives or restores. */
export const VOLUME_ARCHIVE_MOUNT = "/lando-data";

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const reservedPatterns = reservedVolumeEntries.map((entry) => (entry.endsWith("-") ? `${entry}*` : entry));

/** `tar` excludes for the reserved root entries. */
const reservedTarExcludes = reservedPatterns
  .map((pattern) => `--exclude=${shellQuote(`./${pattern}`)}`)
  .join(" ");

/**
 * Publication moves the old contents aside (evacuation), records with a reserved
 * marker that installation started, installs the staged contents, applies staging's
 * owner and mode, and removes staging and the marker. Every phase is resumable from
 * on-disk evidence, so a rerun never evacuates entries it already installed.
 */
const publishFunction = `
reserved_name() {
  case "$1" in
    ${reservedPatterns.join("|")}) return 0;;
  esac
  return 1
}

# Keep an occupied name's earlier entry: use a fresh directory for the second one.
set_aside() {
  if [ -e "$2/\${1##*/}" ] || [ -L "$2/\${1##*/}" ]; then
    aside=$(mktemp -d "$2/.lando-blocked-XXXXXX") || return 1
    mv -- "$1" "$aside/"
  else
    mv -- "$1" "$2/"
  fi
}

evacuate_entries() {
  dest="$1"
  for entry in ./* ./.[!.]* ./..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry#./}
    if reserved_name "$name"; then continue; fi
    set_aside "$entry" "$dest" || return 1
  done
}

install_entries() {
  src="$1"
  for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry##*/}
    if reserved_name "$name"; then continue; fi
    mv -- "$entry" ./ || return 1
  done
}

publish_volume() {
  id="$1"
  stage=".lando-import-$id"
  replaced=".lando-replaced-$id"
  installing=".lando-installing-$id"
  if [ ! -d "$stage" ]; then
    if [ -d "$replaced" ]; then
      rm -f "$installing" || return 1
      return 0
    fi
    printf '%s\\n' "volume publication staging for $id is missing" >&2
    return 1
  fi
  owner=$(stat -c '%u:%g' "$stage") || return 1
  mode=$(stat -c '%a' "$stage") || return 1
  if [ ! -d "$replaced" ]; then
    mkdir "$replaced" || return 1
  fi
  if [ ! -e "$installing" ]; then
    evacuate_entries "$replaced" || return 1
    : > "$installing" || return 1
    sync || return 1
  fi
  install_entries "$stage" || return 1
  chown "$owner" . || return 1
  chmod "$mode" . || return 1
  rm -rf "$stage" || return 1
  rm -f "$installing" || return 1
}`;

/**
 * Moves root entries that occupy a still-staged name into the replaced directory. Each
 * install is one rename inside the volume, so a name still in staging was never installed
 * and its occupant cannot be snapshot data.
 */
const clearOccupiedNamesFunction = `
clear_occupied_names() {
  src="$1"
  for entry in "$src"/* "$src"/.[!.]* "$src"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name=\${entry##*/}
    if reserved_name "$name"; then continue; fi
    [ -e "./$name" ] || [ -L "./$name" ] || continue
    set_aside "./$name" "$2" || return 1
  done
}`;

/**
 * Finishes or discards leftovers of earlier transactions. Staging without a replaced
 * directory never committed, so it is removed. Both together mean the commit point was
 * crossed and publication is resumed, then the old copy disposed. A replaced directory
 * or an installing marker alone means the new contents are installed, because publication
 * removes staging before the marker.
 */
const reconcileFunction = `${clearOccupiedNamesFunction}

reconcile_volume() {
  reconcile_verdict="nothing-to-do"
  for entry in .lando-import-*; do
    [ -d "$entry" ] || continue
    id=\${entry#.lando-import-}
    if [ -d ".lando-replaced-$id" ]; then
      if [ -e ".lando-installing-$id" ]; then
        clear_occupied_names "$entry" ".lando-replaced-$id" || return 1
      fi
      publish_volume "$id" || return 1
      rm -rf ".lando-replaced-$id" || return 1
      reconcile_verdict="finished-swap"
    else
      rm -rf "$entry" || return 1
      if [ "$reconcile_verdict" = "nothing-to-do" ]; then
        reconcile_verdict="discarded-staging"
      fi
    fi
  done
  for entry in .lando-replaced-*; do
    [ -d "$entry" ] || continue
    id=\${entry#.lando-replaced-}
    if [ -d ".lando-import-$id" ]; then continue; fi
    rm -rf "$entry" || return 1
    reconcile_verdict="finished-swap"
  done
  for entry in .lando-installing-*; do
    [ -e "$entry" ] || continue
    id=\${entry#.lando-installing-}
    if [ -d ".lando-import-$id" ] || [ -d ".lando-replaced-$id" ]; then continue; fi
    rm -f "$entry" || return 1
    if [ "$reconcile_verdict" = "nothing-to-do" ]; then
      reconcile_verdict="finished-swap"
    fi
  done
  if [ "$reconcile_verdict" != "nothing-to-do" ]; then
    sync || return 1
  fi
}`;

const scaffolding = `${publishFunction}\n${reconcileFunction}`;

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

/** Create the import staging directory with the root's current owner, then mode. */
const createStagingScript = (id: string): string => `
stage="${volumeStagingDirectory(id)}"
mkdir "$stage" || return 1
chown "$(stat -c '%u:%g' .)" "$stage" || return 1
chmod "$(stat -c '%a' .)" "$stage" || return 1`;

/**
 * Reconcile leftovers, create staging, and stream the archive from stdin into it. A refusal drains
 * stdin first, so the engine reports the exit code instead of a broken attach.
 */
export const volumeArchiveExtractCommand = (id: string, use: VolumeArchiveUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:extract
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${settleLeftovers(use, "cat >/dev/null; ")}
${createStagingScript(id)}
exec tar -xpf - --numeric-owner -C "$stage"`,
];

/** Reconcile leftovers and create an empty staging directory for the caller to fill. */
export const volumeArchiveStageCommand = (id: string, use: VolumeArchiveUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:stage
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${settleLeftovers(use)}
${createStagingScript(id)}`,
];

/** Publication body for a prepared staging directory; callers run it with cwd at the volume root. */
export const volumeArchivePublishScript = (id: string): string =>
  `set -e
${publishFunction}
publish_volume ${shellQuote(id)}`;

/** One uninterruptible publication run for a prepared staging directory. */
export const volumeArchivePublishCommand = (id: string): readonly string[] => [
  "sh",
  "-c",
  `set -e
# lando-volume-helper:publish
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${volumeArchivePublishScript(id)}`,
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
export const volumeArchiveDiscardStagingCommand = (id: string): readonly string[] => [
  "sh",
  "-c",
  `# lando-volume-helper:discard
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)} || exit 1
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
export const volumeSnapshotExtractCommand = (id: string, use: VolumeArchiveUse = {}): readonly string[] => [
  "sh",
  "-c",
  `set -e
set -o pipefail
# lando-volume-helper:snapshot-extract
cd ${shellQuote(VOLUME_ARCHIVE_MOUNT)}
${settleLeftovers(use)}
${createStagingScript(id)}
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
