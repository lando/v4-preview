import { isErrnoCode } from "@lando/sdk/errors";

type DetachedChild = Pick<ReturnType<typeof Bun.spawn>, "pid" | "exited" | "exitCode" | "signalCode">;

const detachedChildren = new Set<DetachedChild>();

export const killProcessTree = (pid: number, signal: "SIGTERM" | "SIGKILL", detached = true): void => {
  if (process.platform === "win32") {
    Bun.spawnSync(["taskkill.exe", "/PID", String(pid), "/T", "/F"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return;
  }
  try {
    process.kill(detached ? -pid : pid, signal);
  } catch (cause) {
    // Darwin skips zombies when signaling a group and returns EPERM if no live member remains.
    if (detached && process.platform === "darwin" && isErrnoCode(cause, "EPERM")) return;
    if (!isErrnoCode(cause, "ESRCH")) throw cause;
  }
};

const killDetachedChildrenOnExit = (): void => {
  for (const child of detachedChildren)
    if (child.exitCode === null && child.signalCode === null) killProcessTree(child.pid, "SIGKILL");
};

export const registerDetachedProcess = (child: DetachedChild): void => {
  if (detachedChildren.size === 0) process.on("exit", killDetachedChildrenOnExit);
  detachedChildren.add(child);
  void child.exited.then(() => {
    if (detachedChildren.delete(child) && detachedChildren.size === 0) {
      process.off("exit", killDetachedChildrenOnExit);
    }
  });
};
