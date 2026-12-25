import { parseImageReference } from "@lando/container-runtime/dialect";
import {
  type AppPlanBase,
  type ServiceName,
  type ServicePlan,
  type VolumeLocator,
  compareDataSeries,
} from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { databaseMigrationUnsettled } from "@lando/state-store/database-migration";
import { Effect } from "effect";
import { type CoveringPlan, storedDataCheck, versionedData } from "./data-version-admission.ts";
import { awaitsImage, sameImageName } from "./data-version-types.ts";

const isPinned = ({ artifact }: ServicePlan): boolean =>
  artifact?.kind === "ref" && artifact.ref.includes("@");

const namedVersions = (reference: string): readonly string[] =>
  parseImageReference(reference).tag.match(/\d+(?:\.\d+)*/gu) ?? [];

/** Whether a reference can only mean an image with this version. */
const namesVersion = (service: ServicePlan, version: string): boolean =>
  service.artifact?.kind === "ref" &&
  !isPinned(service) &&
  namedVersions(service.artifact.ref).some((name) => `${name}.`.startsWith(`${version}.`));

/**
 * Whether the name of an image alone tells that it has the version the service ran before. The tags
 * `17-alpine` and `pg17` tell it for 17. `latest` does not, even when the service ran it before, because
 * a registry can answer it with another version now. Where the record holds no version, the same name
 * tells it if its tag states a whole version.
 */
const namesSameVersion = (
  planned: ServicePlan,
  depth: number,
  { applied, appliedSeries }: CoveringPlan,
): boolean => {
  if (planned.artifact?.kind !== "ref") return false;
  if (isPinned(planned)) return sameImageName(applied, planned);
  const version = appliedSeries?.image;
  return version === undefined
    ? sameImageName(applied, planned) &&
        namedVersions(planned.artifact.ref).some((name) => name.split(".").length >= depth)
    : namesVersion(planned, version);
};

/**
 * The databases whose stored data the real operation reads first, because their image changed or can
 * still change, with the change Lando's records show. `plan` names the images the runtime has now, and
 * `planned` the services as the Landofile states them.
 */
export const uncheckedDataVersions = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly planned: Readonly<Record<string, ServicePlan>>;
  readonly applied: readonly AppPlanBase[];
  readonly located: ReadonlyMap<string, VolumeLocator>;
  /** Services whose image the operation may get from a registry. */
  readonly pulling: ReadonlySet<ServiceName>;
}) {
  const { plan, planned, applied, located, pulling } = input;
  const stateStore = yield* StateStore;
  const unchecked: string[] = [];
  for (const service of Object.values(plan.services)) {
    const data = versionedData(plan, service, applied);
    if (data?.series.imageVersion === undefined) continue;
    const { contract, series, mount, covering } = data;
    if (located.get(mount.store)?.presence === "absent") continue;
    const unsettled = yield* databaseMigrationUnsettled(stateStore, mount.store);
    const source = planned[service.name] ?? service;
    const refreshed = pulling.has(service.name) && (series.image === undefined || !isPinned(source));
    const changed = ((yield* storedDataCheck(stateStore, plan, service, applied))?.changed ?? []).filter(
      (covered) => !covered.unknownChange || !namesSameVersion(source, series.depth, covered),
    );
    const from = changed[0]?.appliedSeries?.image;
    // The versions are stated only where the command cannot end up with another image or refuse them.
    if (
      !unsettled &&
      from !== undefined &&
      series.image !== undefined &&
      series.upgrade !== "unsupported" &&
      compareDataSeries(from, series.image, series.depth) === -1 &&
      (!refreshed || namesVersion(source, series.image))
    ) {
      unchecked.push(`${service.name} (${contract.label} ${from} to ${series.image})`);
      continue;
    }
    if (
      unsettled ||
      changed.length > 0 ||
      covering.length === 0 ||
      ((awaitsImage(service) || refreshed) &&
        !covering.every((covered) => namesSameVersion(source, series.depth, covered)))
    )
      unchecked.push(service.name);
  }
  return unchecked;
});
