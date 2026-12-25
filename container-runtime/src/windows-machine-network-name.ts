const digest = (value: string): string =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, 12);

const PHYSICAL_NAME = /^lando-vm-([0-9a-f]{12})-([0-9a-f]{12})$/u;

/** The machine generation a physical bridge name belongs to, or undefined for any other name. */
export const windowsMachineNetworkGeneration = (name: string): string | undefined =>
  PHYSICAL_NAME.exec(name)?.[1];

/** The physical bridge name for a logical network on the machine created at `createdAt`. */
export const windowsMachineNetworkName = (createdAt: string, logical: string): string =>
  `lando-vm-${digest(createdAt)}-${digest(logical)}`;

/** Whether a physical bridge realizes a logical network, under any machine generation. */
export const isWindowsMachineNetworkName = (physical: string, logical: string): boolean =>
  PHYSICAL_NAME.exec(physical)?.[2] === digest(logical);
