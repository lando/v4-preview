import { ProviderCapabilityError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ParsedDataVersionRecords,
  type ServiceDataVersion,
  type ServiceDataVersionRecord,
  type VolumeMountPlan,
  evaluateDataVersionRecords,
} from "@lando/sdk/schema";
import type { ExecResult, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { dataHelperImage, verifyPinnedHelperDigest } from "./helper-images.ts";
import {
  VOLUME_IMPORT_PREFIX,
  VOLUME_INSTALLING_PREFIX,
  VOLUME_REPLACED_PREFIX,
  VOLUME_WITNESS_FILE,
  VOLUME_WITNESS_STAGE_PREFIX,
} from "./volume-archive-reserved.ts";

const OFFLINE_HELPER_DEADLINE = "30 seconds";
const MAX_RECORD_BYTES = 4096;
const MYSQL_DD_UPGRADE_MARKER = "mysql_dd_upgrade_info";
const MYSQL_DD_UPGRADE_FRAME = `!${MYSQL_DD_UPGRADE_MARKER}`;
const MYSQL_DD_UPGRADE_REASON =
  "an earlier MySQL upgrade did not finish (mysql_dd_upgrade_info is still present)";

const UNREADABLE_RECORD: DataVersionRead = {
  kind: "unavailable",
  reason: "its version record could not be read",
};

export type DataVersionRead =
  | ParsedDataVersionRecords
  /** Every record is missing; an offline read also proves that the volume holds no data. */
  | { readonly kind: "empty" }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      /** The volume holds a restore, import, or upgrade that was cut short; finishing it may make it readable. */
      readonly interrupted?: true;
    };

const RECORD_READ_LOOP = `while [ "$#" -ge 2 ]; do
  kind=$1
  file=$2
  shift 2
  dir=\${file%/*}
  test -x "$dir" || exit 1
  resolved=$(readlink -f -- "$file") && test "$resolved" = "$file" || exit 1
  if [ "$kind" = "innodb-dictionary-header" ] && { test -e "$dir/${MYSQL_DD_UPGRADE_MARKER}" || test -L "$dir/${MYSQL_DD_UPGRADE_MARKER}"; }; then
    printf '${MYSQL_DD_UPGRADE_FRAME}'
  elif test -e "$file" || test -L "$file"; then
    test -f "$file" && test ! -L "$file" || exit 1
    printf '+'
    if [ "$kind" = "innodb-dictionary-header" ]; then
      od -An -v -tu1 -N38 -- "$file" || exit 1
    else
      head -c 4097 -- "$file" || exit 1
    fi
  else
    printf '-'
  fi
  printf '\\000'
done`;

const ROOT_CHECK_SCRIPT = `root=$1
shift
test -d "$root" && test -x "$root" && test -r "$root" || exit 1
resolved_root=$(readlink -f -- "$root") && test "$resolved_root" = "$root" || exit 1
root_state="empty"
for entry in "$root"/* "$root"/.[!.]* "$root"/..?*; do
  test -e "$entry" || test -L "$entry" || continue
  name=\${entry#"$root"/}
  case "$name" in
    ${VOLUME_REPLACED_PREFIX}*|${VOLUME_INSTALLING_PREFIX}*)
      root_state="interrupted"
      break
      ;;
    ${VOLUME_WITNESS_FILE}|${VOLUME_WITNESS_STAGE_PREFIX}*|${VOLUME_IMPORT_PREFIX}*|lost+found)
      ;;
    *)
      root_state="populated"
      ;;
  esac
done
printf '%s\\000' "$root_state"
${RECORD_READ_LOOP}`;

const recordArgs = (records: readonly ServiceDataVersionRecord[]): readonly string[] =>
  records.flatMap((record) => [record.format ?? "text", record.path]);

export const versionRecordCommand = (records: readonly ServiceDataVersionRecord[]): readonly string[] => [
  "sh",
  "-c",
  RECORD_READ_LOOP,
  "lando-data-version",
  ...recordArgs(records),
];

export const offlineVersionRecordCommand = (
  records: readonly ServiceDataVersionRecord[],
  volumeRoot: string,
): readonly string[] => [
  "sh",
  "-c",
  ROOT_CHECK_SCRIPT,
  "lando-data-version",
  volumeRoot,
  ...recordArgs(records),
];

const decodeRecordFrames = (
  frames: readonly string[],
  records: readonly ServiceDataVersionRecord[],
  contract: ServiceDataVersion,
): DataVersionRead => {
  if (frames.length !== records.length) return UNREADABLE_RECORD;
  const files = new Map<string, string>();
  for (const [index, record] of records.entries()) {
    const frame = frames[index];
    if (record.format === "innodb-dictionary-header" && frame === MYSQL_DD_UPGRADE_FRAME)
      return { kind: "unavailable", reason: MYSQL_DD_UPGRADE_REASON };
    if (frame === "-") continue;
    if (frame?.startsWith("+") !== true) return UNREADABLE_RECORD;
    const content = frame.slice(1);
    if (Buffer.byteLength(content) > MAX_RECORD_BYTES) return UNREADABLE_RECORD;
    files.set(record.path, content);
  }
  if (frames.every((frame) => frame === "-")) return { kind: "empty" };
  return evaluateDataVersionRecords(files, contract) ?? UNREADABLE_RECORD;
};

export const decodeVersionRecords = (
  read: ExecResult,
  records: readonly ServiceDataVersionRecord[],
  contract: ServiceDataVersion,
): DataVersionRead => {
  const frames = read.stdout.split("\0");
  return read.exitCode === 0 && frames.at(-1) === ""
    ? decodeRecordFrames(frames.slice(0, -1), records, contract)
    : UNREADABLE_RECORD;
};

export const decodeOfflineVersionRecords = (
  read: ExecResult,
  records: readonly ServiceDataVersionRecord[],
  contract: ServiceDataVersion,
): DataVersionRead => {
  const rootEnd = read.stdout.indexOf("\0");
  if (read.exitCode !== 0 || rootEnd === -1) return UNREADABLE_RECORD;
  const rootState = read.stdout.slice(0, rootEnd);
  if (rootState === "interrupted")
    return {
      kind: "unavailable",
      reason: "an interrupted restore, import, or upgrade left the database storage in a partial state",
      interrupted: true,
    };
  if (rootState !== "empty" && rootState !== "populated") return UNREADABLE_RECORD;
  const decoded = decodeVersionRecords(
    { ...read, stdout: read.stdout.slice(rootEnd + 1) },
    records,
    contract,
  );
  return decoded.kind === "empty" && rootState === "populated"
    ? { kind: "unavailable", reason: "the database storage is not empty and has no version record" }
    : decoded;
};

export const prepareSnapshotHelper = (
  provider: Pick<RuntimeProviderShape, "id" | "capabilities" | "pullArtifact">,
) =>
  provider.capabilities.artifactPull
    ? provider.pullArtifact({ ref: dataHelperImage.ref, policy: "missing" }).pipe(
        Effect.flatMap((pulled) =>
          verifyPinnedHelperDigest({
            helper: dataHelperImage,
            actualDigest: pulled.digest,
            providerId: pulled.providerId,
            operation: "prepareSnapshotHelper",
          }),
        ),
      )
    : Effect.fail(
        new ProviderCapabilityError({
          providerId: provider.id,
          operation: "prepareSnapshotHelper",
          message: `Provider ${provider.id} can't verify Lando's storage helper image because it can't pull images.`,
          capability: "artifactPull",
          requiredValue: true,
          actualValue: false,
          remediation: "Run `lando doctor` to check the provider, or select one that can pull images.",
        }),
      );

export const readOfflineVersion = Effect.fn("DataVersion.readOfflineVersion")(function* (input: {
  readonly provider: Pick<RuntimeProviderShape, "run">;
  readonly plan: AppPlanBase;
  readonly mount: VolumeMountPlan;
  readonly contract: ServiceDataVersion;
}): Effect.fn.Return<DataVersionRead> {
  const { provider, plan, mount, contract } = input;
  const records = contract.series?.records ?? [];
  if (records.length === 0) return { kind: "empty" };
  const root =
    mount.target.length > 1 && mount.target.endsWith("/") ? mount.target.slice(0, -1) : mount.target;
  if (records.some(({ path }) => !path.startsWith(`${root}/`)))
    return { kind: "unavailable", reason: "a version record is outside the database volume" };
  return yield* Effect.scoped(
    provider.run({
      owner: { app: plan.id, plan },
      image: dataHelperImage.ref,
      mounts: [{ ...mount, readOnly: true }],
      command: offlineVersionRecordCommand(records, root),
      captureStdout: true,
      remove: true,
    }),
  ).pipe(
    Effect.timeoutOption(OFFLINE_HELPER_DEADLINE),
    Effect.match({
      onFailure: (): DataVersionRead => ({ kind: "unavailable", reason: "the storage helper failed" }),
      onSuccess: (read): DataVersionRead =>
        Option.isNone(read)
          ? { kind: "unavailable", reason: "the storage helper timed out" }
          : decodeOfflineVersionRecords(read.value, records, contract),
    }),
  );
});

/** Leftovers of a killed import count as free, because the next import removes them first. */
const measureVolumeScript = `du -sk "$0" && df -Pk "$0" && { du -sk "$0/${VOLUME_IMPORT_PREFIX}"* 2>/dev/null || :; }`;

/** The volume's contents and the free space of its file system, in bytes. Undefined when unknown. */
export const measureVolume = Effect.fn("DataVersion.measureVolume")(function* (input: {
  readonly provider: Pick<RuntimeProviderShape, "run">;
  readonly plan: AppPlanBase;
  readonly mount: VolumeMountPlan;
}): Effect.fn.Return<{ readonly used: number; readonly available: number } | undefined> {
  const { provider, plan, mount } = input;
  const measured = yield* Effect.scoped(
    provider.run({
      owner: { app: plan.id, plan },
      image: dataHelperImage.ref,
      mounts: [{ ...mount, readOnly: true }],
      command: ["sh", "-c", measureVolumeScript, mount.target],
      captureStdout: true,
      remove: true,
    }),
  ).pipe(Effect.timeoutOption(OFFLINE_HELPER_DEADLINE), Effect.option, Effect.map(Option.flatten));
  if (Option.isNone(measured) || measured.value.exitCode !== 0) return undefined;
  const [du = "", , df = "", ...staged] = measured.value.stdout.trim().split("\n");
  const leftover = staged.reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0), 0);
  const used = Number.parseInt(du, 10) - leftover;
  const available = Number.parseInt(df.split(/\s+/u)[3] ?? "", 10) + leftover;
  return Number.isFinite(used) && Number.isFinite(available)
    ? { used: used * 1024, available: available * 1024 }
    : undefined;
});
