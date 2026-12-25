import {
  type AppPlanBase,
  type ServiceDataVersionFinding,
  type ServicePlan,
  imageReferenceWithVersion,
  parseContainerDestination,
} from "@lando/sdk/schema";
import type { LogChunk } from "@lando/sdk/services";

/**
 * Lines a start-failure capture reads. A capture bounded to the failed incarnation (`since` its last
 * start) reads up to 200, because a server can log dozens of shutdown steps after its fatal line; an
 * unbounded capture reads the newest 50 across incarnations, so a restart loop still shows earlier
 * crashes. The displayed tail stays capped either way.
 */
export const startupFailureLogLookback = (capture: "incarnation" | "newest"): number =>
  capture === "incarnation" ? 200 : 50;

/**
 * The provider log `since` for an incarnation that started at `startedAtMillis`: whole Unix seconds,
 * which every engine accepts (Docker rejects RFC 3339 here), rounded down so the run's first line is
 * kept. {@link startupFailureLogLines} drops the earlier lines that rounding lets through.
 */
export const incarnationLogSince = (startedAtMillis: number): string =>
  String(Math.floor(startedAtMillis / 1000));

/** `since` is provider-enforced; discard any timestamped older chunks even if the provider rounded it. */
export const startupFailureLogLines = (chunks: readonly LogChunk[], startedAt: number, lookback: number) =>
  chunks
    .filter(({ timestamp }) => timestamp === undefined || timestamp.getTime() >= startedAt)
    .flatMap(({ line }) => line.split("\n"))
    .slice(-lookback);

export const startupLogsCommand = (plan: AppPlanBase, service: string): string =>
  plan.extensions["@lando/core/scratch"] !== undefined
    ? `lando scratch:logs ${plan.id} -s ${service}`
    : plan.id === "global"
      ? `lando global:logs -s ${service}`
      : `lando logs -s ${service}`;

/** The command that starts the app again; a scratch app has none. */
export const startupRetryCommand = (plan: AppPlanBase): string | undefined =>
  plan.extensions["@lando/core/scratch"] !== undefined
    ? undefined
    : plan.id === "global"
      ? "lando global:start"
      : "lando start";

/** A reset command needs an exact, unambiguous, whole data volume in a user app. */
export const resettableDatabaseMount = (
  plan: AppPlanBase,
  service: ServicePlan,
  target: string | undefined,
) => {
  if (target === undefined || plan.id === "global" || plan.extensions["@lando/core/scratch"] !== undefined)
    return undefined;
  const parsed = parseContainerDestination(target);
  if (!parsed.ok || parsed.value !== target) return undefined;
  const [mount, ...others] = service.mounts.filter((entry) => entry.target === target);
  if (mount?.type !== "volume" || mount.subpath !== undefined || others.length > 0) return undefined;
  const store = plan.stores.find(({ name }) => name === mount.store);
  return store?.kind === "data" && store.scope !== "global" ? mount : undefined;
};

/** Quotes one argument of a suggested command only when a POSIX shell would split or expand it. */
export const shellWord = (arg: string): string =>
  /^[A-Za-z0-9_./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

export const resetDatabaseStorageCommand = (service: string, target: string): string =>
  `lando storage:reset -s ${shellWord(service)} --path ${shellWord(target)}`;

/** Where to select `version`. A Debian and an Alpine image can sort text differently, so a variant is kept. */
const versionPinAdvice = (service: ServicePlan, family: string, version: string): string => {
  const image = service.artifact?.kind === "ref" ? service.artifact.ref : undefined;
  // Service types publish plain tags such as `postgres:17`. The author wrote anything else.
  if (image === undefined || (image.startsWith(`${family}:`) && /:[\d.]+$/u.test(image)))
    return `set \`services.${service.name}.type\` back to \`${family}:${version}\` if it is a catalog version, or `;
  const pinned = imageReferenceWithVersion(image, version);
  return pinned === undefined ? "" : `set \`services.${service.name}.image\` to \`${pinned}\`, or `;
};

export const dataVersionRemediation = (
  plan: AppPlanBase,
  service: ServicePlan,
  diagnostic: { readonly finding: ServiceDataVersionFinding; readonly hint?: string },
): string => {
  const { finding, hint } = diagnostic;
  const label = service.dataVersion?.label ?? "database";
  const current =
    finding.dataVersion === undefined ? `the previous ${label} version` : `${label} ${finding.dataVersion}`;
  const family = service.serviceTypeId?.split(":")[0] ?? service.type;
  const versionPin =
    finding.dataVersion !== undefined && (family === "mariadb" || family === "mysql" || family === "postgres")
      ? versionPinAdvice(service, family, finding.dataVersion)
      : "";
  const restore = `${versionPin}restore the previous compatible \`image:\` under \`services.${service.name}\` with an unversioned type.`;
  const extra = hint === undefined ? "" : ` ${hint}`;
  if (plan.extensions["@lando/core/scratch"] !== undefined)
    return `Use ${current} in the scratch source configuration before creating another scratch.${extra}`;
  if (plan.id === "global")
    return `To keep using this data, ${restore} Run \`lando global:start\` only with a compatible image. To move data to another version, prefer a pre-upgrade export and verify it can be imported before replacing volumes. Importing across versions is not guaranteed. \`lando global:destroy --volumes\` deletes all global service data, not just this database.${extra}`;
  if (hint !== undefined) return `To keep using this data, ${restore}${extra}`;
  const mount = resettableDatabaseMount(plan, service, service.dataVersion?.target);
  const exportAdvice = `If you need a new export, restore the compatible configuration, start the server if needed, and run \`lando db:export dump.sql.gz --service ${service.name}\`. Importing across versions is not guaranteed.`;
  const commands =
    mount === undefined
      ? exportAdvice
      : `${exportAdvice} Verify the dump, then select the desired version and run \`${resetDatabaseStorageCommand(service.name, mount.target)}\`; that deletes the selected data volume, and Lando takes no snapshot of it. After the reset starts the service, import with \`lando db:import dump.sql.gz --service ${service.name} --yes\`.`;
  return finding.direction === "downgrade"
    ? `To keep using this data, ${restore} To move to the older version, prefer an export taken before the upgrade. ${commands}`
    : `To keep using this data, ${restore} The selected server cannot open these files in place. ${commands}`;
};
