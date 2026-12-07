import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  appIdentityKey,
} from "@lando/sdk/schema";
import { DateTime } from "effect";

import type { AdoptionReceipt } from "../src/data-root-ownership.ts";
import {
  AGENT_SESSION_LABEL,
  APP_LABEL,
  STORAGE_SCOPE_LABEL,
  STORE_LABEL,
  VOLUME_INSTANCE_LABEL,
  VOLUME_OWNER_LABEL,
} from "../src/labels.ts";
import { plannedStoreVolumeMatcher, unusedAppVolumeMatcher } from "../src/planned-volume-proof.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";

const appRoot = AbsolutePath.make("/srv/apps/proof");
const dataRoot = AbsolutePath.make("/srv/data");

const plan: AppPlan = {
  id: AppId.make("proof"),
  name: "proof",
  slug: "proof",
  root: appRoot,
  provider: ProviderId.make("lando"),
  identity: { appRoot, dataRoot, ownerKey: appIdentityKey("owner", appRoot) },
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  extensions: {},
  metadata: { resolvedAt: DateTime.makeUnsafe("2026-09-01T00:00:00Z"), source: "test", runtime: 4 },
};

const store = { name: "proof_data", scope: "app", kind: "data" } as const;
const labels = volumeCreationLabels(plan, store);
const withoutDataRoot = (current: Readonly<Record<string, string>>) => {
  const { [LANDO_DATA_ROOT_LABEL]: _dataRoot, ...rest } = current;
  return rest;
};

const adoptionReceipt: AdoptionReceipt = {
  kind: "volume",
  nativeName: store.name,
  volumeInstance: labels[VOLUME_INSTANCE_LABEL],
  dataRoot,
  providerId: plan.provider,
  appRoot,
  appId: plan.id,
};

const otherRoot = AbsolutePath.make("/srv/apps/other");
const otherIdentityPlan: AppPlan = {
  ...plan,
  root: otherRoot,
  identity: { appRoot: otherRoot, dataRoot, ownerKey: appIdentityKey("owner", otherRoot) },
};

const deviationCases: ReadonlyArray<{
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}> = [
  {
    name: "another plan's data id",
    labels: volumeCreationLabels({ ...plan, id: AppId.make("another") }, store),
  },
  { name: "another plan's owner root", labels: volumeCreationLabels(otherIdentityPlan, store) },
  { name: "another data id in its labels", labels: { ...labels, [APP_LABEL]: "another-app" } },
  { name: "another owner root in its labels", labels: { ...labels, [VOLUME_OWNER_LABEL]: otherRoot } },
  {
    name: "another provider",
    labels: volumeCreationLabels({ ...plan, provider: ProviderId.make("docker") }, store),
  },
  {
    name: "a cache class",
    labels: volumeCreationLabels(plan, { ...store, kind: "cache" }),
  },
  {
    name: "a global scope",
    labels: volumeCreationLabels(plan, { ...store, scope: "global" }),
  },
  { name: "another store label", labels: { ...labels, [STORE_LABEL]: "another_data" } },
  { name: "another scope label", labels: { ...labels, [STORAGE_SCOPE_LABEL]: "service" } },
  { name: "a foreign data-root label", labels: { ...labels, [LANDO_DATA_ROOT_LABEL]: "/srv/other" } },
  { name: "a missing data-root label", labels: withoutDataRoot(labels) },
];

test("planned store proof accepts the labels volumeCreationLabels wrote", () => {
  expect(plannedStoreVolumeMatcher(plan, store, [])(store.name, labels)).toBe(true);
});

test.each(deviationCases)("planned store proof rejects $name", ({ labels: candidate }) => {
  expect(plannedStoreVolumeMatcher(plan, store, [])(store.name, candidate)).toBe(false);
});

test("planned store proof accepts a missing data-root label covered by an adoption receipt", () => {
  expect(plannedStoreVolumeMatcher(plan, store, [adoptionReceipt])(store.name, withoutDataRoot(labels))).toBe(
    true,
  );
});

test("unused-volume proof accepts only owned data no longer in the plan", () => {
  const declared = { ...store, name: "still-planned" };
  const matcher = unusedAppVolumeMatcher({ ...plan, stores: [declared] }, []);
  const candidates = [
    [store.name, labels],
    [declared.name, volumeCreationLabels(plan, declared)],
    ...deviationCases
      .filter(({ name }) => name !== "another scope label")
      .map(({ labels: candidate }) => [store.name, candidate] as const),
    [store.name, { ...labels, [AGENT_SESSION_LABEL]: "" }],
    ["some-other-native-name", labels],
  ] as const;
  expect(candidates.filter(([name, owned]) => matcher(name, owned))).toEqual([[store.name, labels]]);
});
