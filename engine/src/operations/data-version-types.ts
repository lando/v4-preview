import type {
  AppPlanBase,
  PortablePath,
  ServiceDataMigration,
  ServiceDataVersion,
  ServiceName,
  ServicePlan,
  VolumeMountPlan,
} from "@lando/sdk/schema";
import type { DataVersionEvidence } from "./data-version-judgment.ts";

export type DataVersionSeries = NonNullable<ServiceDataVersion["series"]>;

interface DataUpgradeBase {
  readonly service: ServiceName;
  readonly target: PortablePath;
  readonly store: string;
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly source: DataVersionEvidence | "applied-plan";
  /** Volume generation proven at admission. Absent when admission could not prove the volume. */
  readonly admittedGeneration?: string;
  /** How the data moves when the new server cannot open it. Absent when that server upgrades it. */
  readonly migration?: ServiceDataMigration;
}

/** The migration of a contract, as a field to spread into an upgrade. */
export const migrationField = ({
  upgrade,
}: Pick<DataVersionSeries, "upgrade">): Pick<DataUpgradeBase, "migration"> =>
  typeof upgrade === "string" ? {} : { migration: upgrade };

/** A version this engine reads from the image, for a service whose image nobody has looked at yet. */
export const awaitsImage = ({ dataVersion }: ServicePlan) =>
  dataVersion?.series?.imageVersion !== undefined &&
  dataVersion.series.image === undefined &&
  dataVersion.series.imageId === undefined;

export const sameImageName = (left: ServicePlan, right: ServicePlan): boolean =>
  left.artifact?.kind === "ref" && right.artifact?.kind === "ref" && left.artifact.ref === right.artifact.ref;

export type ContainerDataUpgrade = DataUpgradeBase & {
  readonly kind: "container";
  readonly appliedPlan: AppPlanBase;
};

export type OfflineVolumeDataUpgrade = DataUpgradeBase & {
  readonly kind: "offline-volume";
  readonly appliedPlan?: AppPlanBase | undefined;
};

export type DataUpgrade = ContainerDataUpgrade | OfflineVolumeDataUpgrade;

export interface OfflineDataVersionCheck {
  readonly service: ServiceName;
  readonly target: PortablePath;
  readonly store: string;
  readonly contract: ServiceDataVersion;
  readonly series: DataVersionSeries;
  readonly appliedPlan: AppPlanBase | undefined;
  readonly appliedSeries: string | undefined;
  readonly container: "stopped" | "absent";
  /** Nothing shows that the image changed, so a version that cannot be read is not worth a warning. */
  readonly quiet: boolean;
}

/** Whether a mount nested in the data mount hides a version record, so the volume's own copy proves nothing. */
export const mountShadowsRecords = (
  mounts: readonly { readonly target: string }[],
  mount: VolumeMountPlan,
  recordPaths: readonly string[],
): boolean => {
  const shadows = (target: string, path: string) =>
    target.startsWith(`${mount.target}/`) && (target === path || path.startsWith(`${target}/`));
  return recordPaths.some((path) => mounts.some(({ target }) => shadows(target, path)));
};

export const dataMount = (service: ServicePlan, target: PortablePath): VolumeMountPlan | undefined =>
  service.mounts.find(
    (mount): mount is VolumeMountPlan => mount.type === "volume" && mount.target === target,
  );

export const withContracts = <P extends AppPlanBase>(
  plan: P,
  contracts: ReadonlyMap<ServiceName, ServiceDataVersion>,
): P =>
  contracts.size === 0
    ? plan
    : {
        ...plan,
        services: Object.fromEntries(
          Object.entries(plan.services).map(([name, service]) => {
            const dataVersion = contracts.get(service.name);
            return [name, dataVersion === undefined ? service : { ...service, dataVersion }];
          }),
        ),
      };
