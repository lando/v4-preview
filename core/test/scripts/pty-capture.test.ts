import { expect, test } from "bun:test";

import { capturePty } from "../../../scripts/pty-capture.ts";

const command = { cmd: ["unused"], cwd: process.cwd(), env: {} };

const fakeChild = (initiallyExited = false) => {
  const result = Promise.withResolvers<number>();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let closed = 0;
  let killed = 0;
  const exit = (code: number) => {
    exitCode = code;
    result.resolve(code);
  };
  if (initiallyExited) exit(0);
  return {
    child: {
      exited: result.promise,
      get exitCode() {
        return exitCode;
      },
      get signalCode() {
        return signalCode;
      },
      terminal: {
        close: () => {
          closed += 1;
        },
      },
      kill: (signal: "SIGKILL") => {
        killed += 1;
        signalCode = signal;
        result.resolve(137);
      },
    },
    exit,
    counts: () => ({ closed, killed }),
  };
};

test("captures bytes arriving after process exit, before the PTY closes", async () => {
  const fixture = fakeChild();
  const captured = await capturePty(command, {
    spawn: (_, callbacks) => {
      callbacks.data(Buffer.from("first"));
      fixture.exit(0);
      setImmediate(() => {
        callbacks.data(Buffer.from("last"));
        callbacks.exit();
      });
      return fixture.child;
    },
  });
  expect(captured.output).toBe("firstlast");
  expect(captured.code).toBe(0);
  expect(fixture.counts()).toEqual({ closed: 1, killed: 0 });
});

test("fails explicitly and closes an exited child's terminal if EOF never arrives", async () => {
  const fixture = fakeChild(true);
  await expect(
    capturePty(command, {
      drainTimeoutMs: 10,
      spawn: (_, callbacks) => {
        callbacks.data(Buffer.from("partial"));
        return fixture.child;
      },
    }),
  ).rejects.toThrow("PTY output did not drain after child exit; capture is incomplete");
  expect(fixture.counts()).toEqual({ closed: 1, killed: 0 });
});

test("kills and closes a running child on data callback failure", async () => {
  const fixture = fakeChild();
  await expect(
    capturePty(
      {
        ...command,
        onChunk: () => {
          throw new Error("callback defect");
        },
      },
      {
        spawn: (_, callbacks) => {
          callbacks.data(Buffer.from("chunk"));
          return fixture.child;
        },
      },
    ),
  ).rejects.toThrow("PTY data callback failed");
  expect(fixture.counts()).toEqual({ closed: 1, killed: 1 });
});

test("kills and closes a child that does not exit", async () => {
  const fixture = fakeChild();
  await expect(
    capturePty(command, {
      processTimeoutMs: 10,
      spawn: () => fixture.child,
    }),
  ).rejects.toThrow("PTY child did not exit before the timeout");
  expect(fixture.counts()).toEqual({ closed: 1, killed: 1 });
});

test("reports callback failure even if child exit and EOF are already observed", async () => {
  const fixture = fakeChild(true);
  await expect(
    capturePty(
      {
        ...command,
        onChunk: () => {
          throw new Error("callback defect");
        },
      },
      {
        spawn: (_, callbacks) => {
          callbacks.data(Buffer.from("chunk"));
          callbacks.exit();
          return fixture.child;
        },
      },
    ),
  ).rejects.toThrow("PTY data callback failed");
  expect(fixture.counts()).toEqual({ closed: 1, killed: 0 });
});

test("bounds cleanup even when a killed child's exit promise never settles", async () => {
  const fixture = fakeChild();
  let killed = false;
  await expect(
    capturePty(command, {
      processTimeoutMs: 10,
      drainTimeoutMs: 10,
      spawn: () => ({
        ...fixture.child,
        kill: () => {
          killed = true;
        },
      }),
    }),
  ).rejects.toThrow("PTY child did not exit during cleanup");
  expect(killed).toBe(true);
  expect(fixture.counts().closed).toBe(1);
});
