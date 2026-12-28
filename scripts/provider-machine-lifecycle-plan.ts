import type { ProviderAcceptanceCellPlan, ProviderAcceptanceCheckPlan } from "./provider-matrix-plan.ts";

export const COMPOSE_KNOBS_TRANSPORT_CHECK = {
  id: "compose-knobs-transport",
  label: "Compose knob request serialization through platform IPC transport",
  command: ["bun", "test", "./container-runtime/test/compose-knobs-transport.test.ts"],
} as const satisfies ProviderAcceptanceCheckPlan;

const bunTest = (testNamePattern: string): readonly string[] => [
  "bun",
  "test",
  "./plugins/provider-lando/test/machine-lifecycle-live.integration.test.ts",
  "--test-name-pattern",
  testNamePattern,
];

const managedMachineChecks = [
  {
    id: "machine-lifecycle",
    label: "Managed Podman machine native init, start, stop, restart, and destroy",
    command: bunTest("managed machine start stop destroy"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const managedWindowsMachineChecks = [
  COMPOSE_KNOBS_TRANSPORT_CHECK,
  ...managedMachineChecks,
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const systemMachineChecks = [
  {
    id: "machine-lifecycle",
    label: "System Podman machine native init, start, stop, restart, and destroy",
    command: bunTest("system Podman machine start stop destroy"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const podmanMachineCommand = {
  env: "LANDO_TEST_PODMAN_COMMAND",
  defaultValue: "podman",
  label: "Podman machine command",
} as const;

export const MACHINE_LIFECYCLE_ACCEPTANCE_CELLS = [
  {
    id: "lando-machine-macos",
    engine: "Lando managed Podman machine on macOS",
    platform: "darwin",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_LANDO_MACHINE_MACOS",
    provider: "lando",
    releaseBlocking: false,
    installPodman6: false,
    setup: "machine-lifecycle",
    requiredEnv: "LANDO_TEST_PROVIDER_LANDO_MACHINE_LIFECYCLE",
    requiredEnvValue: "1",
    requiredCommand: podmanMachineCommand,
    checks: managedMachineChecks,
  },
  {
    id: "lando-machine-windows",
    engine: "Lando managed Podman machine on Windows",
    platform: "win32",
    runsOn: "windows-2025",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_LANDO_MACHINE_WINDOWS",
    provider: "lando",
    releaseBlocking: false,
    installPodman6: false,
    setup: "machine-lifecycle",
    requiredEnv: "LANDO_TEST_PROVIDER_LANDO_MACHINE_LIFECYCLE",
    requiredEnvValue: "1",
    requiredCommand: podmanMachineCommand,
    checks: managedWindowsMachineChecks,
  },
  {
    id: "podman-machine-macos",
    engine: "System Podman machine on macOS",
    platform: "darwin",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_PODMAN_MACHINE_MACOS",
    provider: "podman",
    releaseBlocking: false,
    installPodman6: false,
    setup: "machine-lifecycle",
    requiredEnv: "LANDO_TEST_PROVIDER_PODMAN_MACHINE_LIFECYCLE",
    requiredEnvValue: "1",
    requiredCommand: podmanMachineCommand,
    checks: systemMachineChecks,
  },
  {
    id: "podman-machine-windows",
    engine: "System Podman machine on Windows",
    platform: "win32",
    runsOn: "windows-2025",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_PODMAN_MACHINE_WINDOWS",
    provider: "podman",
    releaseBlocking: false,
    installPodman6: false,
    setup: "machine-lifecycle",
    requiredEnv: "LANDO_TEST_PROVIDER_PODMAN_MACHINE_LIFECYCLE",
    requiredEnvValue: "1",
    requiredCommand: podmanMachineCommand,
    checks: systemMachineChecks,
  },
] as const satisfies readonly ProviderAcceptanceCellPlan[];
