export const APP_DATA_IDENTITY_VERSION = 2;
/** Every version that holds `name` where the current one does, so a reader of only that needs no migration. */
export const APP_DATA_NAME_VERSIONS: readonly number[] = [1, APP_DATA_IDENTITY_VERSION];

export const appDataIdentityKey = (ownerKey: string): string => `${ownerKey}.json`;

export const appDataIdentityLocation = (key: string) => ({
  root: "userData" as const,
  namespace: "app-data-identity",
  key,
  version: APP_DATA_IDENTITY_VERSION,
});
