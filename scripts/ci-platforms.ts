export interface CiPlatform {
  readonly id: string;
  readonly runsOn: string;
  readonly bunTarget: string;
  readonly binaryName: string;
  readonly timeoutMinutes: number;
  readonly providerTimeoutMinutes: number;
  readonly liveProviderIntegration: boolean;
  /**
   * Legs the generated guide scenario job runs as. Split a cell whose p90 passes 60% of its
   * 30-minute cap instead of raising the cap, which stays a stall detector.
   */
  readonly guideScenarioShards: number;
}

/**
 * Test execution uses one current host; portable builds retain the older glibc baseline.
 */
export const LINUX_X64_TEST_RUNNER = "ubuntu-26.04";
export const LINUX_X64_CI_RUNNERS = [LINUX_X64_TEST_RUNNER] as const;

/** Reference Linux x64 runner — older glibc for portable compiled binaries. */
export const LINUX_X64_PRIMARY_RUNNER = "ubuntu-24.04";

export const isWindowsCiPlatform = (platform: Pick<CiPlatform, "id">): boolean =>
  platform.id.startsWith("windows-");

export const releaseBinaryFileName = (platform: Pick<CiPlatform, "id">): string =>
  `lando-${platform.id}${isWindowsCiPlatform(platform) ? ".exe" : ""}`;

export const CI_PLATFORMS: ReadonlyArray<CiPlatform> = [
  {
    id: "darwin-arm64",
    runsOn: "macos-15",
    bunTarget: "bun-darwin-arm64",
    binaryName: "lando",
    timeoutMinutes: 30,
    providerTimeoutMinutes: 20,
    liveProviderIntegration: false,
    guideScenarioShards: 1,
  },
  {
    id: "darwin-x64",
    runsOn: "macos-15-intel",
    bunTarget: "bun-darwin-x64",
    binaryName: "lando",
    timeoutMinutes: 30,
    providerTimeoutMinutes: 20,
    liveProviderIntegration: false,
    guideScenarioShards: 2,
  },
  {
    id: "linux-arm64",
    runsOn: "ubuntu-24.04-arm",
    bunTarget: "bun-linux-arm64",
    binaryName: "lando",
    timeoutMinutes: 30,
    providerTimeoutMinutes: 25,
    liveProviderIntegration: false,
    guideScenarioShards: 1,
  },
  {
    id: "linux-x64",
    runsOn: LINUX_X64_PRIMARY_RUNNER,
    bunTarget: "bun-linux-x64",
    binaryName: "lando",
    timeoutMinutes: 30,
    // The live services suite rebuilds every image it builds (suites clean up after themselves) and
    // runs about 36 minutes; keep headroom above it.
    providerTimeoutMinutes: 50,
    liveProviderIntegration: true,
    guideScenarioShards: 1,
  },
  {
    id: "windows-x64",
    runsOn: "windows-2022",
    bunTarget: "bun-windows-x64",
    binaryName: "lando-windows-x64.exe",
    timeoutMinutes: 35,
    providerTimeoutMinutes: 20,
    liveProviderIntegration: false,
    guideScenarioShards: 2,
  },
  {
    id: "windows-arm64",
    // Native GitHub-hosted ARM Windows runner used by oven-sh/setup-bun.
    // windows-11-vs2026-arm is the VS2026 image; GH migrates windows-11-arm
    // onto it by 2026-09-30. Prefer the stable windows-11-arm label.
    runsOn: "windows-11-arm",
    bunTarget: "bun-windows-arm64",
    binaryName: "lando-windows-arm64.exe",
    timeoutMinutes: 35,
    providerTimeoutMinutes: 20,
    liveProviderIntegration: false,
    guideScenarioShards: 3,
  },
];

export type PlatformReadinessCell = {
  readonly id: string;
  readonly provider: "lando" | "docker";
  readonly bundleKey: string;
  readonly bundleMode: "current-commit" | "published" | "none";
  readonly cadence: "evidence";
  readonly runsOn: string | readonly string[];
};

export const PLATFORM_READINESS_CELLS: ReadonlyArray<PlatformReadinessCell> = [
  {
    id: "linux-x64",
    provider: "lando",
    bundleKey: "linux-x64",
    bundleMode: "current-commit",
    cadence: "evidence",
    runsOn: LINUX_X64_TEST_RUNNER,
  },
  {
    id: "linux-arm64",
    provider: "lando",
    bundleKey: "linux-arm64",
    bundleMode: "current-commit",
    cadence: "evidence",
    runsOn: "ubuntu-24.04-arm",
  },
  {
    id: "darwin-arm64",
    provider: "lando",
    bundleKey: "darwin-arm64",
    bundleMode: "published",
    cadence: "evidence",
    runsOn: ["self-hosted", "lando-virt", "macOS", "ARM64"],
  },
  {
    id: "darwin-x64",
    provider: "docker",
    bundleKey: "none",
    bundleMode: "none",
    cadence: "evidence",
    runsOn: ["self-hosted", "lando-virt", "macOS", "X64"],
  },
  {
    id: "windows-x64",
    provider: "lando",
    bundleKey: "win32-x64",
    bundleMode: "current-commit",
    cadence: "evidence",
    runsOn: ["self-hosted", "lando-virt", "Windows", "X64"],
  },
  {
    id: "windows-arm64",
    provider: "lando",
    bundleKey: "win32-arm64",
    bundleMode: "current-commit",
    cadence: "evidence",
    runsOn: ["self-hosted", "lando-virt", "Windows", "ARM64"],
  },
] as const satisfies ReadonlyArray<PlatformReadinessCell>;
