import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  SCRATCH_PLAN_EXTENSION_KEY,
  type VolumeIdentity,
  type VolumeLocator,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeAppPlanFixture } from "@lando/sdk/test";
import type { AdoptionReceipt } from "../src/data-root-ownership.ts";
import {
  AGENT_SESSION_LABEL,
  APP_LABEL,
  STORAGE_SCOPE_LABEL,
  STORE_LABEL,
  VOLUME_INSTANCE_LABEL,
  VOLUME_OWNER_LABEL,
} from "../src/labels.ts";
import {
  plannedStoreVolumeMatcher,
  provePlannedVolume,
  unusedAppVolumeMatcher,
} from "../src/planned-volume-proof.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";

const appRoot = AbsolutePath.make("/srv/apps/proof");
const dataRoot = AbsolutePath.make("/srv/data");

const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("proof"),
  name: "proof",
  slug: "proof",
  root: appRoot,
  provider: ProviderId.make("lando"),
  identity: { appRoot, dataRoot, ownerKey: appIdentityKey("owner", appRoot) },
  services: {},
});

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
const otherIdentityPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  root: otherRoot,
  identity: { appRoot: otherRoot, dataRoot, ownerKey: appIdentityKey("owner", otherRoot) },
  primaryService: plan.primaryService,
});

const scratchPlan: AppPlan = {
  ...plan,
  extensions: { ...plan.extensions, [SCRATCH_PLAN_EXTENSION_KEY]: { id: plan.id } },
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
  { name: "a scratch app with the same id and root", labels: volumeCreationLabels(scratchPlan, store) },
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

test("planned store proof for a scratch app rejects the user app's volume of the same id and root", () => {
  const matches = plannedStoreVolumeMatcher(scratchPlan, store, []);
  expect(matches(store.name, volumeCreationLabels(scratchPlan, store))).toBe(true);
  expect(matches(store.name, labels)).toBe(false);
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

const generation = labels[VOLUME_INSTANCE_LABEL] ?? "vol-gen-1";
const expectedLocation = { nativeName: store.name, coordinationKey: "coord:proof_data" };
const baseIdentity = (): VolumeIdentity => ({
  nativeName: store.name,
  coordinationKey: expectedLocation.coordinationKey,
  generation,
  ownerRoot: appRoot,
  origin: "created",
});
const presentLocator = (
  overrides: Partial<{
    readonly coordinationKey: string;
    readonly identity: VolumeIdentity;
    readonly labels: Readonly<Record<string, string>>;
  }> = {},
) => ({
  ...expectedLocation,
  presence: "present" as const,
  identity: baseIdentity(),
  labels,
  ...overrides,
});

test("provePlannedVolume returns absent when the located volume is absent at the expected location", () => {
  expect(
    provePlannedVolume({
      plan,
      store,
      expected: expectedLocation,
      locator: { ...expectedLocation, presence: "absent" },
    }),
  ).toEqual({ kind: "absent" });
});

test("provePlannedVolume returns present for a valid Lando-created volume and accepts adoption receipts", () => {
  const locator = presentLocator();
  expect(provePlannedVolume({ plan, store, expected: expectedLocation, locator })).toEqual({
    kind: "present",
    identity: locator.identity,
    labels,
  });

  const withoutRoot = withoutDataRoot(labels);
  const receiptLocator = presentLocator({ labels: withoutRoot });
  expect(
    provePlannedVolume({ plan, store, expected: expectedLocation, locator: receiptLocator }),
  ).toMatchObject({
    kind: "unproven",
  });
  expect(
    provePlannedVolume({
      plan,
      store,
      expected: expectedLocation,
      locator: receiptLocator,
      receipts: [adoptionReceipt],
    }),
  ).toEqual({ kind: "present", identity: receiptLocator.identity, labels: withoutRoot });
});

test("provePlannedVolume returns unproven for adopted, moved, foreign-owner, or mismatched volumes", () => {
  const cases: ReadonlyArray<readonly [string, VolumeLocator]> = [
    ["location changed", presentLocator({ coordinationKey: "coord:other" })],
    ["presence not established", { ...expectedLocation }],
    ["adopted volume", presentLocator({ identity: { ...baseIdentity(), origin: "adopted" } })],
    ["missing identity", { ...expectedLocation, presence: "present", labels }],
    ["identity location mismatch", presentLocator({ identity: { ...baseIdentity(), nativeName: "other" } })],
    ["foreign ownerRoot", presentLocator({ identity: { ...baseIdentity(), ownerRoot: otherRoot } })],
    ["instance label mismatch", presentLocator({ labels: { ...labels, [VOLUME_INSTANCE_LABEL]: "other" } })],
    ["missing ownership labels", presentLocator({ labels: { [VOLUME_INSTANCE_LABEL]: generation } })],
  ];
  for (const [label, locator] of cases) {
    expect(provePlannedVolume({ plan, store, expected: expectedLocation, locator }), label).toMatchObject({
      kind: "unproven",
    });
  }
});
