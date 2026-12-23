import type {
  AppPlanBase,
  PortablePath,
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
}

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
  readonly series: DataVersionSeries & { readonly image: string };
  readonly appliedPlan: AppPlanBase | undefined;
  readonly appliedSeries: string | undefined;
  readonly container: "stopped" | "absent";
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
