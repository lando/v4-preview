import { engineIdentityFor } from "@lando/sdk/engine-placement";

const markerName = "lando-storage-identity-v1";
const original = "00000000-0000-4000-8000-000000000001";
const replacement = "8923f071-a53e-4d37-bc4c-7aa20e6d8e58";

export const podmanStorage = (endpoint: string, replaced = false) => {
  const uuid = replaced ? replacement : original;
  const digest = engineIdentityFor(["podman-storage-v1", uuid], endpoint).fingerprint;
  return {
    identity: { endpoint, fingerprint: `podman-storage-v1:${digest}` },
    path: `/volumes/${markerName}`,
    response: {
      status: 200,
      body: JSON.stringify({
        Name: markerName,
        Driver: "local",
        Options: {},
        Labels: {
          "dev.lando.storage-identity-version": "1",
          "dev.lando.storage-identity": uuid,
        },
      }),
    },
  };
};
