import { LINUX_X64_TEST_RUNNER } from "./ci-platforms.ts";
import {
  COMPOSE_KNOBS_TRANSPORT_CHECK,
  MACHINE_LIFECYCLE_ACCEPTANCE_CELLS,
} from "./provider-machine-lifecycle-plan.ts";

export type ProviderAcceptanceCellId =
  | "docker-desktop-macos"
  | "docker-engine-linux"
  | "docker-engine-linux-latest"
  | "lando-machine-macos"
  | "lando-machine-windows"
  | "podman-desktop-macos"
  | "podman-machine-macos"
  | "podman-machine-windows"
  | "lando-podman6-linux"
  | "podman-podman6-linux"
  | "lima-macos"
  | "orbstack-macos";

type ProviderId = "docker" | "podman" | "lando";

export interface ProviderAcceptanceCheckPlan {
  readonly id: string;
  readonly label: string;
  readonly command: readonly string[];
}

export interface ProviderAcceptanceCellPlan {
  readonly id: ProviderAcceptanceCellId;
  readonly engine: string;
  readonly platform: "linux" | "darwin" | "win32";
  /** GitHub-hosted runner. Absent when GitHub offers none that can run the cell. */
  readonly runsOn?: string;
  /** Repository variable that names a prepared runner. It wins over `runsOn`. */
  readonly runnerVariable?: `PROVIDER_MATRIX_RUNNER_${string}`;
  readonly provider: ProviderId;
  readonly releaseBlocking: boolean;
  readonly installPodman6: boolean;
  readonly setup:
    | "app-lifecycle"
    | "docker-engine"
    | "docker-engine-latest"
    | "managed-lando"
    | "homebrew-podman"
    | "machine-lifecycle"
    | "podman-desktop";
  readonly requiredEnv?: string;
  readonly requiredEnvValue?: string;
  readonly requiredCommand?: {
    readonly env: string;
    readonly defaultValue: string;
    readonly label: string;
  };
  readonly checks: readonly ProviderAcceptanceCheckPlan[];
}

const bunTest = (path: string, testNamePattern?: string): readonly string[] =>
  testNamePattern === undefined
    ? ["bun", "test", `./${path}`]
    : ["bun", "test", `./${path}`, "--test-name-pattern", testNamePattern];

const podmanStorageLifecycleCheck = {
  id: "storage-lifecycle",
  label: "Live anonymous and named volume lifetime with exact-ID cleanup",
  command: bunTest("plugins/provider-lando/test/anonymous-volume-lifecycle.integration.test.ts"),
} as const satisfies ProviderAcceptanceCheckPlan;

const nativeInitCheck = {
  id: "native-init",
  label: "Live native init TERM, handler marker, orphan reaping, and control cases",
  command: bunTest("plugins/provider-lando/test/native-init.integration.test.ts"),
} as const satisfies ProviderAcceptanceCheckPlan;

const landoChecks = [
  {
    id: "managed-setup-readiness",
    label: "Managed setup/readiness gates",
    command: bunTest("plugins/provider-lando/test/setup-version-gate.test.ts"),
  },
  COMPOSE_KNOBS_TRANSPORT_CHECK,
  podmanStorageLifecycleCheck,
  nativeInitCheck,
  {
    id: "sdk-provider-contract",
    label: "SDK provider contract against live Podman socket",
    command: bunTest(
      "plugins/provider-lando/test/contract.integration.test.ts",
      "passes the SDK provider contract suite against a live Podman socket",
    ),
  },
  {
    id: "lando-bring-up",
    label: "Apply/start lifecycle seam coverage through provider-lando fake API",
    command: bunTest(
      "plugins/provider-lando/test/bring-up.integration.test.ts",
      "RuntimeProvider apply delegates to bringUp",
    ),
  },
  {
    id: "lando-bring-down",
    label: "Stop/destroy lifecycle coverage through provider-lando",
    command: bunTest("plugins/provider-lando/test/bring-down.integration.test.ts"),
  },
  {
    id: "lando-exec",
    label: "Exec lifecycle coverage against a live Podman service",
    command: bunTest("plugins/provider-lando/test/exec.integration.test.ts"),
  },
  {
    id: "lando-logs",
    label: "Logs seam coverage through provider-lando fake API",
    command: bunTest("plugins/provider-lando/test/logs.integration.test.ts"),
  },
  {
    id: "lando-inspect-health",
    label: "Health/readiness seam coverage through the shared container runtime",
    command: bunTest("container-runtime/test/inspect-health.test.ts"),
  },
  {
    id: "lando-image-resolution-pull",
    label: "Image pull seam coverage through the shared container runtime",
    command: bunTest("container-runtime/test/image-pull.test.ts"),
  },
  {
    id: "lando-volume-cleanup",
    label: "Volume cleanup seam coverage through the shared container runtime",
    command: bunTest("container-runtime/test/volume-prune.test.ts"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const podmanChecks = [
  podmanStorageLifecycleCheck,
  nativeInitCheck,
  {
    id: "sdk-provider-contract",
    label: "SDK provider contract against live Podman socket",
    command: bunTest(
      "plugins/provider-podman/test/contract.integration.test.ts",
      "passes the SDK provider contract suite against a live Podman socket",
    ),
  },
  {
    id: "podman-capabilities",
    label: "Podman provider capability declaration",
    command: bunTest("plugins/provider-podman/test/capabilities.test.ts"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const podmanDesktopChecks = [
  {
    id: "sdk-provider-contract",
    label: "SDK provider contract against live Podman Desktop socket",
    command: bunTest("plugins/provider-podman/test/desktop.integration.test.ts"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const dockerChecks = [
  {
    id: "storage-lifecycle",
    label: "Live anonymous and named volume lifetime with exact-ID cleanup",
    command: bunTest("plugins/provider-docker/test/anonymous-volume-lifecycle.integration.test.ts"),
  },
  {
    id: "sdk-provider-contract",
    label: "SDK provider contract against live Docker Engine socket",
    command: bunTest(
      "plugins/provider-docker/test/contract.integration.test.ts",
      "runs the provider contract suite against a live Docker Engine socket",
    ),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

// Features only a current Docker Engine has. The workflow asserts each passed, though the cell is advisory.
const dockerLatestFeatureChecks = [
  {
    id: "exec-umask-mode",
    label: "lando exec creates 0644 files",
    command: bunTest(
      "plugins/provider-docker/test/exec-umask.integration.test.ts",
      "lando exec creates 0644 files",
    ),
  },
  {
    id: "health-start-interval",
    label: "Docker Engine API 1.44+ honors healthcheck start_interval",
    command: bunTest(
      "plugins/provider-docker/test/healthcheck-start-interval.integration.test.ts",
      "honors healthcheck start_interval",
    ),
  },
  {
    id: "nginx-private-checkout",
    label: "Stock nginx serves private checkout files on native rootful Docker Engine",
    command: [
      "env",
      "LANDO_TEST_NGINX_PRIVATE=docker",
      ...bunTest(
        "core/test/live/nginx-route-cli-live.integration.test.ts",
        "serves private checkout files through a local Docker publication",
      ),
    ],
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

export const DOCKER_LATEST_ASSERTED_CHECK_IDS: readonly string[] = dockerLatestFeatureChecks.map(
  (check) => check.id,
);

const appLifecycleChecks = [
  {
    id: "app-lifecycle",
    label: "Start, route, exec, share files, stop, restart, and destroy an app through the compiled CLI",
    command: bunTest("core/test/live/native-app-lifecycle-live.integration.test.ts"),
  },
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

const macosDockerCell = {
  platform: "darwin",
  provider: "docker",
  releaseBlocking: false,
  installPodman6: false,
  setup: "app-lifecycle",
  requiredEnv: "LANDO_TEST_APP_LIFECYCLE",
  requiredEnvValue: "docker",
  checks: appLifecycleChecks,
} as const satisfies Partial<ProviderAcceptanceCellPlan>;

const dockerLatestChecks = [
  ...dockerChecks,
  ...dockerLatestFeatureChecks,
] as const satisfies readonly ProviderAcceptanceCheckPlan[];

export const PROVIDER_ACCEPTANCE_CELLS: readonly ProviderAcceptanceCellPlan[] = [
  {
    ...macosDockerCell,
    id: "docker-desktop-macos",
    engine: "Docker Desktop",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_DOCKER_DESKTOP_MACOS",
  },
  {
    id: "docker-engine-linux",
    engine: "Docker Engine",
    platform: "linux",
    runsOn: LINUX_X64_TEST_RUNNER,
    provider: "docker",
    releaseBlocking: true,
    installPodman6: false,
    setup: "docker-engine",
    requiredEnv: "LANDO_TEST_DOCKER_SOCKET",
    checks: dockerChecks,
  },
  {
    id: "docker-engine-linux-latest",
    engine: "Docker Engine latest",
    platform: "linux",
    runsOn: "ubuntu-26.04",
    provider: "docker",
    releaseBlocking: false,
    installPodman6: false,
    setup: "docker-engine-latest",
    requiredEnv: "LANDO_TEST_DOCKER_SOCKET",
    checks: dockerLatestChecks,
  },
  {
    id: "podman-desktop-macos",
    engine: "Podman Desktop",
    platform: "darwin",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_PODMAN_DESKTOP_MACOS",
    provider: "podman",
    releaseBlocking: false,
    installPodman6: false,
    setup: "podman-desktop",
    requiredEnv: "LANDO_TEST_PODMAN_DESKTOP_SOCKET",
    checks: podmanDesktopChecks,
  },
  ...MACHINE_LIFECYCLE_ACCEPTANCE_CELLS,
  {
    id: "lando-podman6-linux",
    engine: "Lando managed Podman 6",
    platform: "linux",
    runsOn: LINUX_X64_TEST_RUNNER,
    provider: "lando",
    releaseBlocking: true,
    installPodman6: false,
    setup: "managed-lando",
    requiredEnv: "LANDO_TEST_PODMAN_SOCKET",
    checks: landoChecks,
  },
  {
    id: "podman-podman6-linux",
    engine: "Podman 6",
    platform: "linux",
    runsOn: LINUX_X64_TEST_RUNNER,
    provider: "podman",
    releaseBlocking: true,
    installPodman6: true,
    setup: "homebrew-podman",
    requiredEnv: "LANDO_TEST_PODMAN_SOCKET",
    checks: podmanChecks,
  },
  {
    ...macosDockerCell,
    id: "lima-macos",
    engine: "Lima",
    // GitHub's Apple silicon runners cannot start a Linux VM; its Intel runners can.
    runsOn: "macos-15-intel",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_LIMA_MACOS",
  },
  {
    ...macosDockerCell,
    id: "orbstack-macos",
    engine: "OrbStack",
    runnerVariable: "PROVIDER_MATRIX_RUNNER_ORBSTACK_MACOS",
  },
] as const;

class UnknownProviderAcceptanceCellError extends Error {
  constructor(readonly cellId: string) {
    super(`Unknown provider acceptance cell: ${cellId}`);
    this.name = "UnknownProviderAcceptanceCellError";
  }
}

export const buildProviderAcceptancePlan = (cellId: ProviderAcceptanceCellId): ProviderAcceptanceCellPlan => {
  const cell = PROVIDER_ACCEPTANCE_CELLS.find((candidate) => candidate.id === cellId);
  if (cell === undefined) throw new UnknownProviderAcceptanceCellError(cellId);
  return cell;
};
