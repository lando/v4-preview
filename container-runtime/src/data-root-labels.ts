import {
  LANDO_DATA_ROOT_LABEL,
  LANDO_NETWORK_ROLE_LABEL,
  LANDO_SHARED_NETWORK_ROLE,
} from "@lando/sdk/schema";

export const dataRootLabels = (dataRoot: string | undefined): Readonly<Record<string, string>> =>
  dataRoot === undefined ? {} : { [LANDO_DATA_ROOT_LABEL]: dataRoot };

export const sharedNetworkLabels = (dataRoot: string): Readonly<Record<string, string>> => ({
  ...dataRootLabels(dataRoot),
  [LANDO_NETWORK_ROLE_LABEL]: LANDO_SHARED_NETWORK_ROLE,
});

/**
 * Whether the labels mark a data root's shared network. The caller proves the exact name, because only it
 * knows the physical one: a provider may rename a planned network for the engine it runs on.
 */
export const ownsSharedCrossAppNetwork = (
  dataRoot: string,
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean =>
  labels?.[LANDO_DATA_ROOT_LABEL] === dataRoot &&
  labels[LANDO_NETWORK_ROLE_LABEL] === LANDO_SHARED_NETWORK_ROLE;
