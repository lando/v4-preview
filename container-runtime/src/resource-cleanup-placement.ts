import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AbsolutePath, EngineIdentity } from "@lando/sdk/schema";
import type { OwnedResourcesCleanupOptions } from "@lando/sdk/services";
import { foreignEngineDiagnosis } from "./engine-identity.ts";
import type { InventoryGroup, OwnedResource } from "./resource-ownership-inventory.ts";
import type { SkippedVolume } from "./teardown-volumes.ts";

export const checkCleanupPlacement = (input: {
  readonly root: AbsolutePath;
  readonly providerId: string;
  readonly current: EngineIdentity | undefined;
  readonly appIds: OwnedResourcesCleanupOptions["appIds"];
  readonly owned: readonly OwnedResource[];
  readonly foreign: readonly InventoryGroup[];
}): SkippedVolume[] | ProviderUnavailableError => {
  const { root, providerId, current, appIds, owned, foreign } = input;
  const requested = (resource: OwnedResource) => appIds === undefined || appIds.includes(resource.appId);
  const holdings = foreign.flatMap(({ engine, resources }) =>
    engine === undefined ? [] : resources.filter(requested).map((resource) => ({ engine, resource })),
  );
  const [first] = holdings;
  // No owner kind reaches the provider layer and `--root` refuses an existing folder, so name both
  // forms: either forgets this root's records for that provider and removes nothing there.
  const forgetCommand = `Run \`lando destroy --provider=${providerId} --keep-data --yes\` from ${root}, or \`lando destroy --root ${root} --provider=${providerId} --keep-data --yes\` if that folder is gone, to forget Lando's records`;
  if (first !== undefined && !owned.some(requested)) {
    const { engine: recorded } = first;
    const diagnosis = foreignEngineDiagnosis({
      providerId,
      recorded,
      current,
      forget: `${forgetCommand} without removing anything from that engine.`,
    });
    return new ProviderUnavailableError({
      providerId,
      operation: "resource-ownership",
      message: diagnosis.message,
      remediation: diagnosis.remediation,
      details: {
        reason: "foreign-engine",
        root,
        endpoint: recorded.endpoint,
        engine: recorded.fingerprint,
        ...(current === undefined
          ? {}
          : { currentEndpoint: current.endpoint, currentEngine: current.fingerprint }),
      },
    });
  }
  return holdings.map(({ engine: recorded, resource }) => {
    const diagnosis = foreignEngineDiagnosis({
      providerId,
      recorded,
      current,
      forget: `${forgetCommand} for ${resource.nativeName} without removing it from that engine.`,
    });
    return {
      appId: resource.appId,
      kind: resource.kind,
      resource: resource.nativeName,
      reason: diagnosis.message,
      remediation: diagnosis.remediation,
    };
  });
};
