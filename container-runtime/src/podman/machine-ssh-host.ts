// Default host adapter for the Podman machine SSH bridge: resolves binaries and runs the long-lived
// reverse-forwarding ssh process.
import { delimiter, join } from "node:path";

export class BridgeCommandError extends Error {}

export interface MachineSshBridgeProcess {
  readonly waitReady: () => Promise<void>;
  /** Resolves with the child exit code when the reverse-forward process ends. */
  readonly exited: Promise<number>;
  readonly close: () => Promise<void>;
}
export interface MachineSshBridgeHost {
  readonly which: (name: string) => string | undefined;
  readonly run: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  readonly start: (command: string, args: ReadonlyArray<string>) => MachineSshBridgeProcess;
}

/**
 * Finds the SSH client. Git Bash puts its own `ssh.exe` first on PATH, and that one cannot use Windows
 * names such as `NUL`, so the client Windows ships wins when it is installed.
 */
export const findSshClient = (
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined => {
  const path = env.PATH ?? env.Path ?? "";
  const system =
    name === "ssh.exe" && env.SystemRoot ? `${join(env.SystemRoot, "System32", "OpenSSH")}${delimiter}` : "";
  return Bun.which(name, { PATH: `${system}${path}` }) ?? undefined;
};

export const defaultHost: Omit<MachineSshBridgeHost, "run"> = {
  which: (name) => findSshClient(name),
  start: (command, args) => {
    const child = Bun.spawn([command, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    let stderr = "";
    let closePromise: Promise<void> | undefined;
    const drain = (async () => {
      for await (const chunk of child.stderr)
        stderr = (stderr + new TextDecoder().decode(chunk)).slice(-4096);
    })();
    return {
      exited: child.exited,
      waitReady: async () => {
        const reader = child.stdout.getReader();
        const timeout = setTimeout(() => child.kill(), 15_000);
        try {
          let output = "";
          while (output.length < 1024) {
            const next = await reader.read();
            if (next.done)
              throw new BridgeCommandError(`SSH reverse forwarding exited before readiness: ${stderr}`);
            output += new TextDecoder().decode(next.value);
            if (output.includes("LANDO_BRIDGE_READY\n")) return;
          }
          throw new BridgeCommandError("SSH reverse forwarding did not report readiness.");
        } finally {
          clearTimeout(timeout);
          reader.releaseLock();
        }
      },
      close: () => {
        closePromise ??= (async () => {
          child.stdin.end();
          const timeout = setTimeout(() => child.kill(), 3_000);
          try {
            await Promise.all([child.exited, drain]);
          } finally {
            clearTimeout(timeout);
          }
        })();
        return closePromise;
      },
    };
  },
};
