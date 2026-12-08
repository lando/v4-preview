import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect } from "effect";
import { RESOURCE_OWNERSHIP_VERSION, makeResourceOwnershipStore } from "../src/resource-ownership.ts";

const root = AbsolutePath.make("/apps/unchanged");
const providerId = ProviderId.make("test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("1970-01-01T00:00:00.000Z"),
  source: "test",
  runtime: 4 as const,
};
const plan: AppPlan = {
  id: AppId.make("app"),
  name: "app",
  slug: "app",
  root,
  identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
  provider: providerId,
  services: {
    [ServiceName.make("web")]: {
      name: ServiceName.make("web"),
      type: "compose",
      provider: providerId,
      artifact: { kind: "ref", ref: "alpine:3.20" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  stores: [{ name: "data", kind: "data", scope: "app" }],
  routes: [],
  fileSync: [],
  metadata,
  extensions: {},
};

interface Envelope {
  readonly version: number;
  readonly writtenBy?: string;
  readonly data: Record<string, unknown> & {
    readonly groups: ReadonlyArray<{ readonly resources: unknown }>;
  };
}

/** An inventory prepared once, whose stored envelope then names a different writer. */
const prepared = async () => {
  const state = makeTestStateStore({ writer: "lando-current" });
  const store = makeResourceOwnershipStore(
    "test",
    makePluginStateStore(state.service, AbsolutePath.make("/data"), {
      enforce: async () => undefined,
      verify: async () => undefined,
    }),
  );
  await Effect.runPromise(store.prepare(plan));
  const file = [...state.snapshot().keys()].find((path) => path.includes("resource-ownership"));
  if (file === undefined) throw new Error("expected an inventory file");
  const path = AbsolutePath.make(file);
  const read = async (): Promise<Envelope> =>
    JSON.parse(new TextDecoder().decode((await Effect.runPromise(state.readRaw(path))) ?? undefined));
  const write = (envelope: Omit<Envelope, "data"> & { readonly data: unknown }) =>
    Effect.runPromise(state.writeRaw(path, JSON.stringify(envelope)));
  await write({ ...(await read()), writtenBy: "lando-earlier" });
  return { store, read, write };
};

test("preparing an unchanged inventory leaves the stored record untouched", async () => {
  const { store, read } = await prepared();

  await Effect.runPromise(store.prepare(plan));

  expect((await read()).writtenBy).toBe("lando-earlier");
});

test("preparing a plan that adds a resource rewrites the inventory", async () => {
  const { store, read } = await prepared();
  const wider: AppPlan = {
    ...plan,
    stores: [...plan.stores, { name: "cache", kind: "cache", scope: "app" }],
  };

  await Effect.runPromise(store.prepare(wider));

  expect((await read()).writtenBy).toBe("lando-current");
});

test("preparing an unchanged inventory read from a legacy version rewrites it at the current version", async () => {
  const { store, read, write } = await prepared();
  const { groups, ...owner } = (await read()).data;
  await write({ version: 3, data: { ...owner, resources: groups[0]?.resources } });

  await Effect.runPromise(store.prepare(plan));

  expect(await read()).toMatchObject({ version: RESOURCE_OWNERSHIP_VERSION, writtenBy: "lando-current" });
});
