import { type AppPlan, LANDO_DATA_ROOT_LABEL, type VolumeRef } from "../schema/index.ts";

type TestStore = AppPlan["stores"][number];
/**
 * Stamps the labels a real provider writes at volume creation. Injected because the SDK
 * cannot import `@lando/container-runtime`, which owns `volumeCreationLabels`.
 */
export type TestVolumeLabeler = (
  plan: AppPlan,
  store: TestStore,
  generation: string,
) => Readonly<Record<string, string>>;
export interface TestProviderVolumesOptions {
  readonly volumeLabels?: TestVolumeLabeler;
}

/** The data-root label plus whatever the injected labeler adds for one created test volume. */
export const testVolumeCreationLabels = (
  plan: AppPlan,
  ref: VolumeRef,
  generation: string,
  labeler: TestVolumeLabeler | undefined,
): Readonly<Record<string, string>> => {
  const store = plan.stores.find((entry) => entry.name === ref.store) ?? {
    name: ref.store,
    scope: ref.scope ?? "app",
    kind: "data" as const,
  };
  const dataRoot = plan.identity?.dataRoot;
  return {
    ...(dataRoot === undefined ? {} : { [LANDO_DATA_ROOT_LABEL]: dataRoot }),
    ...(labeler === undefined ? {} : labeler(plan, store, generation)),
  };
};
