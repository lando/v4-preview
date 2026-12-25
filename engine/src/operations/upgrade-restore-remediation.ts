import {
  type VersionSource,
  dataVersionRemediation,
  selectVersionThen,
} from "@lando/container-runtime/data-version-diagnostic";
import { confirmedSeries, snapshotDataSeries } from "@lando/container-runtime/snapshot-data-series";
import { causeRemediation } from "@lando/sdk/command-result";
import { ServiceDataVersionError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type LandofileShape,
  type ServiceDataVersion,
  type ServiceDataVersionFinding,
  type ServiceName,
  type ServicePlan,
  type SnapshotId,
  type VolumeMountPlan,
  compareDataSeries,
  planAppIdentity,
  planDataId,
  sameImageReference,
} from "@lando/sdk/schema";
import { DataMover, type DataMoverError } from "@lando/sdk/services";
import { Context, DateTime, Effect, Option, Result } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { DataUpgrade } from "./data-version-types.ts";
import { type IncompleteStartCommand, rerunCommand } from "./start-incomplete-notice.ts";

/**
 * The command a refusal tells the user to run again. Tooling and library callers only start the app, so
 * they keep the default.
 */
export const ContinueCommand = Context.Reference<IncompleteStartCommand>("@lando/engine/ContinueCommand", {
  defaultValue: () => ({ verb: "start" }),
});

/** The services as the Landofile writes them, which decide whether `type` or `image` selects a version. */
export const AuthoredServices = Context.Reference<LandofileShape["services"]>(
  "@lando/engine/AuthoredServices",
  { defaultValue: () => undefined },
);

/** The Landofile key that decides which version a service runs. */
const versionKey = Effect.fnUntraced(function* (service: ServiceName) {
  const authored = (yield* AuthoredServices)?.[service];
  if (authored?.build !== undefined && "context" in authored.build) return "build" as const;
  return authored?.image === undefined ? ("type" as const) : ("image" as const);
});

/**
 * What decides the version of a database. `applied` is the service as it ran with `version`, whose image
 * counts only when the same reference doesn't name another version now.
 */
const versionSource = Effect.fnUntraced(function* (
  service: ServicePlan,
  version: string,
  applied: ServicePlan | undefined,
): Effect.fn.Return<VersionSource> {
  const key = yield* versionKey(service.name);
  if (key === "build") return { key };
  const image = service.artifact?.kind === "ref" ? service.artifact.ref : undefined;
  const before = applied?.artifact;
  const series = applied?.dataVersion?.series;
  const used =
    image !== undefined &&
    before?.kind === "ref" &&
    before.origin !== "build" &&
    !sameImageReference(before.ref, image) &&
    series?.image !== undefined &&
    compareDataSeries(series.image, version, series.depth) === 0
      ? before.ref
      : undefined;
  return { key, image, used };
});

/** `Dec 22, 14:03` in the user's time zone, with the year when it isn't this one. */
export const restorePointTime = Effect.fnUntraced(function* (createdAt: string) {
  const saved = DateTime.makeUnsafe(createdAt);
  const year = (at: DateTime.DateTime) => DateTime.formatLocal(at, { year: "numeric" });
  const thisYear = year(saved) === year(yield* DateTime.now);
  return DateTime.formatLocal(saved, {
    locale: "en-US",
    ...(thisYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
});

const restoreCommand = (id: SnapshotId, service: ServiceName) =>
  `lando db:restore ${id} --service ${service}`;

/** `savesRestorePoint` is whether this command still copies the data before it changes. */
export const warnDatabaseVersionUnverified = Effect.fnUntraced(function* (input: {
  readonly service: ServiceName;
  readonly reason: string;
  readonly savesRestorePoint: boolean;
  readonly warned?: Set<ServiceName>;
}) {
  const { service, reason, savesRestorePoint, warned } = input;
  if (warned?.has(service)) return;
  warned?.add(service);
  yield* publishCommandWarnings([
    {
      code: "LANDO_DATABASE_VERSION_UNVERIFIED",
      message: `The database version for ${service} could not be verified: ${reason}.${savesRestorePoint ? "" : " No restore point was saved."}`,
      remediation: `Check that the existing data matches the version that \`services.${service}.${yield* versionKey(service)}\` selects.`,
      context: { service: String(service), reason },
    },
  ]);
});

/** What a finished move of a database's data did not carry over. */
export const warnMigrationNotes = (input: {
  readonly upgrade: DataUpgrade;
  readonly notes: readonly string[];
  readonly restorePoint: SnapshotId | undefined;
}) => {
  const { upgrade, notes, restorePoint } = input;
  const { service, label, from, to } = upgrade;
  return publishCommandWarnings([
    {
      code: "LANDO_DATABASE_MIGRATION_NOTES",
      message: `Lando left something out when it moved ${service} from ${label} ${from} to ${to}: ${notes.join(" ")}`,
      remediation:
        restorePoint === undefined
          ? `Check whether ${service} still needs it, and set it again for ${label} ${to}.`
          : `Check whether ${service} still needs it. Restore point ${restorePoint} has the ${label} ${from} data.`,
      context: { service: String(service), from, to },
    },
  ]);
};

/**
 * A snapshot of this exact volume that the selected version can open: one the user named, or else the
 * newest restore point. Fails when the snapshots could not be listed, which says nothing about them.
 */
const findRestorePoint = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
  readonly store: string;
  readonly label: string;
  readonly depth: 1 | 2;
  readonly series: string;
  readonly family: string | undefined;
  readonly generation: string | undefined;
}): Effect.fn.Return<ServiceDataVersionError["restorePoint"], DataMoverError> {
  const mover = yield* Effect.serviceOption(DataMover);
  if (Option.isNone(mover) || input.family === undefined || input.generation === undefined) return undefined;
  const command = yield* ContinueCommand;
  const owner = planAppIdentity(input.plan);
  const snapshots = yield* mover.value.listSnapshots({
    app: planDataId(input.plan),
    ownerKey: owner.ownerKey,
    store: input.store,
    service: input.service,
  });
  const { label } = input;
  let newest: ServiceDataVersionError["restorePoint"];
  for (const { id, createdAt, metadata, sourceVolumeGeneration } of snapshots.toReversed()) {
    const named = command.restorePoints?.includes(id) === true;
    const resolved = snapshotDataSeries(metadata, input.depth);
    const series = confirmedSeries(resolved);
    if (
      (!named && (newest !== undefined || metadata?.recoveryReason !== "upgrade")) ||
      metadata?.family !== input.family ||
      (sourceVolumeGeneration ?? metadata.volumeInstanceId) !== input.generation ||
      (resolved?.label !== undefined && resolved.label !== label) ||
      series === undefined ||
      compareDataSeries(series, input.series, input.depth) !== 0
    )
      continue;
    const point = {
      id,
      createdAt: DateTime.formatIso(createdAt),
      label,
      series,
      command: `${rerunCommand(command)} --restore-point ${id}`,
    };
    if (named) return point;
    newest = point;
  }
  return newest;
});

/** A Dockerfile can inherit a version variable from its base image and install another server. */
const inheritedVersionAdvice = Effect.fnUntraced(function* (
  service: ServicePlan & { readonly dataVersion: ServiceDataVersion },
) {
  const { label, series } = service.dataVersion;
  return series?.imageVersion === undefined || (yield* versionKey(service.name)) !== "build"
    ? ""
    : ` If the Dockerfile installs another ${label} version than its base image has, set \`ENV ${series.imageVersion.env}\` to that version in it.`;
});

/** The advice of an upgrade whose old data has a restore point: go back, or stay by selecting the new version. */
const restorePointRemediation = Effect.fnUntraced(function* (input: {
  readonly restorePoint: NonNullable<ServiceDataVersionError["restorePoint"]>;
  readonly service: ServicePlan;
  readonly family: string;
  readonly dataVersion: string;
  readonly applied: ServicePlan | undefined;
}) {
  const { restorePoint, service, family, dataVersion, applied } = input;
  const { label, series, createdAt, command } = restorePoint;
  const source = yield* versionSource(service, dataVersion, applied);
  const keep = selectVersionThen(service.name, source, { family, label }, dataVersion);
  return `To go back to the ${label} ${series} restore point from ${yield* restorePointTime(createdAt)}, run \`${command}\`. Lando saves the ${dataVersion} data as an undo point first. To keep the ${dataVersion} data instead, ${keep} \`lando start\`.`;
});

/** What an upgrade's closing notice says about its restore point. */
export const upgradeRestorePointNotice = Effect.fnUntraced(function* (input: {
  readonly id: SnapshotId;
  readonly service: ServicePlan;
  readonly label: string;
  readonly from: string;
  readonly applied: ServicePlan | undefined;
  /** Lando read the old version from the data itself, so `lando start` can offer the restore point. */
  readonly verified: boolean;
}) {
  const { id, service, label, from, applied, verified } = input;
  const available = `Restore point ${id} is available for ${service.name}`;
  const family = service.connection?.family;
  if (family === undefined) return `${available}.`;
  const source = yield* versionSource(service, from, applied);
  const select = selectVersionThen(service.name, source, { family, label }, from);
  return verified
    ? `${available}. To go back to ${label} ${from}, ${select} \`lando start\`.`
    : `${available}, but Lando could not confirm that its data is from ${label} ${from}. To go back to it anyway, ${select} \`${restoreCommand(id, service.name)} --any-series\`, then \`lando start\`.`;
});

const containerUnchangedText = (state: "running" | "stopped" | "absent"): string => {
  switch (state) {
    case "running":
      return "the previous container is still running unchanged";
    case "stopped":
      return "the previous container was not replaced";
    case "absent":
      return "no container was created or replaced";
    default:
      return state satisfies never;
  }
};

export const refuseDataVersion = Effect.fnUntraced(function* (input: {
  readonly desired: AppPlanBase;
  readonly appliedPlan?: AppPlanBase | undefined;
  readonly service: ServicePlan & { readonly dataVersion: ServiceDataVersion };
  readonly mount: VolumeMountPlan;
  readonly providerId: string;
  readonly finding: ServiceDataVersionFinding & { readonly imageVersion: string };
  readonly generation: string | undefined;
  readonly containerState: "running" | "stopped" | "absent";
}) {
  const { desired, appliedPlan, service, mount, providerId, finding, generation } = input;
  const { label, series } = service.dataVersion;
  const { dataVersion: from, imageVersion: to } = finding;
  const lookupPlan = appliedPlan ?? desired;
  const applied = appliedPlan?.services[service.name];
  const data =
    finding.evidence === "running-image"
      ? `data last opened by ${label} ${from}`
      : `data with recorded ${label} version ${from}`;
  const family = service.connection?.family;
  const listed =
    finding.direction === "downgrade" && from !== undefined && series !== undefined
      ? yield* Effect.result(
          findRestorePoint({
            plan: lookupPlan,
            service: service.name,
            store: mount.store,
            label,
            depth: series.depth,
            series: to,
            family,
            generation,
          }),
        )
      : Result.succeed(undefined);
  const restorePoint = Result.getOrUndefined(listed);
  const unlisted = Result.isFailure(listed) ? listed.failure : undefined;
  const advice =
    restorePoint === undefined || family === undefined || from === undefined
      ? `${dataVersionRemediation(desired, service, { finding })}${yield* inheritedVersionAdvice(service)}`
      : yield* restorePointRemediation({ restorePoint, service, family, dataVersion: from, applied });
  const unchanged = containerUnchangedText(input.containerState);
  return yield* new ServiceDataVersionError({
    app: desired.name,
    service: service.name,
    providerId,
    image: service.artifact?.kind === "ref" ? service.artifact.ref : to,
    ...(applied?.artifact?.kind === "ref" ? { appliedImage: applied.artifact.ref } : {}),
    dataVersion: finding,
    ...(restorePoint === undefined ? {} : { restorePoint }),
    message: `Service ${service.name}: ${unchanged}. ${label} ${to} cannot open ${data}.`,
    remediation:
      unlisted === undefined
        ? advice
        : `Lando could not look for a restore point, because it could not list the snapshots of ${service.name}: ${unlisted.message} ${causeRemediation(unlisted) ?? "Run `lando doctor`."} Then run the same command again. ${advice}`,
    ...(unlisted === undefined ? {} : { cause: unlisted }),
  });
});
