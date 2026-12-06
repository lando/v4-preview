import { defaultAcquisitionFingerprint } from "../src/port-acquisition.ts";

export const common = {
  httpPort: 80,
  httpsPort: 443,
  fingerprint: defaultAcquisitionFingerprint(),
};
export const direct = { ...common, mode: "direct" } as const;
export const needsHelper = { ...common, mode: "needs-helper" } as const;
export const fallback = {
  ...common,
  mode: "fallback",
  httpPort: 8080,
  httpsPort: 8443,
  fallbackReasons: { http: "occupied", https: "occupied" },
} as const;
export const httpFallback = { ...fallback, httpsPort: 443, fallbackReasons: { http: "occupied" } } as const;
export const activeHelper = {
  ...common,
  mode: "socket-helper",
  helperInstalled: true,
  socketsActive: true,
  bindHttpPort: 38080,
  bindHttpsPort: 38443,
} as const;

// Plain JSON produced by classification, helper acquisition, reuse, and confirmation.
export const currentRecords = [
  ...[direct, fallback, needsHelper].flatMap((record) =>
    [undefined, false, true].map((helperInstalled) => ({
      ...record,
      ...(helperInstalled === undefined ? {} : { helperInstalled, socketsActive: false as const }),
    })),
  ),
  httpFallback,
  { ...fallback, httpPort: 80, fallbackReasons: { https: "unknown" } },
  activeHelper,
  { ...activeHelper, appliedFingerprint: common.fingerprint },
  { ...direct, helperInstalled: false, appliedFingerprint: common.fingerprint },
] as const;
