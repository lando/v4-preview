import { engineIdentityFor } from "@lando/sdk/engine-placement";

export const snapshotStoragePath = "/volumes/lando-storage-identity-v1";

const uuid = (store: "original" | "replacement") =>
  store === "original" ? "00000000-0000-4000-8000-000000000001" : "00000000-0000-4000-8000-000000000002";

export const snapshotStorageIdentity = (endpoint: string) => {
  const identity = engineIdentityFor(["podman-storage-v1", uuid("original")], endpoint);
  return { ...identity, fingerprint: `podman-storage-v1:${identity.fingerprint}` };
};

export const snapshotStorageResponse = (store: "original" | "replacement") => ({
  status: 200,
  body: JSON.stringify({
    Name: "lando-storage-identity-v1",
    Driver: "local",
    Options: {},
    Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": uuid(store) },
  }),
});
