import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { uninstall as uninstallEffect } from "@lando/engine/operations/uninstall";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";

const repoRoot = resolve(import.meta.dirname, "../../..");
export const tempRoots: string[] = [];
export const makeTempRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lando-install-lifecycle-"));
  tempRoots.push(root);
  return root;
};

export const uninstall = (options: Parameters<typeof uninstallEffect>[0]) =>
  uninstallEffect(options).pipe(Effect.provide(PrivateFileAccessService.layer));

export const sandboxUninstallIo = (root: string) =>
  ({
    shellProfilePath: join(root, ".profile"),
    listDiscoveredApps: async () => [],
    cleanupDiscoveredApps: async () => {},
    teardownRuntimeService: async () => ({ stopped: [], notStopped: [] }),
    readManagedProviderMachine: () => ({ ownership: "absent" as const }),
    teardownProviderMachines: async () => ({ removed: false }),
    teardownHostProxySessions: async () => {},
    terminateRuntimeBinProcesses: async () => {},
    elevate: async () => {
      throw new Error("sandbox uninstall must not elevate");
    },
  }) satisfies Partial<NonNullable<Parameters<typeof uninstallEffect>[0]>>;

export const runLifecycleChild = async (cmd: readonly string[], env: NodeJS.ProcessEnv) => {
  const proc = Bun.spawn({
    cmd: [...cmd],
    cwd: repoRoot,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("LANDO_")),
      ),
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 90_000,
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr, signal: proc.signalCode };
};
