import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { EventError } from "@lando/sdk/errors";
import { EventService, type HostChangeStepRunner, type ProcessRunner } from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { Deferred, Effect, Fiber, Result, Stream } from "effect";

import { makeWindowsStoreChange } from "../src/windows-store-change.ts";
import { makeWindowsTrust } from "../src/windows-trust.ts";

const { rootA, rootB, contract } = TEST_CERTIFICATES;
const WINDOWS_TEMP = "C:\\Users\\me\\AppData\\Local\\Temp With Spaces";
const processResult = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout, stderr });

let sandbox: string;
beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "lando-wsl-change-"));
});
afterEach(() => rm(sandbox, { recursive: true, force: true }));

const setup = async (
  options: {
    readonly plannedRoot?: string | null;
    readonly ensuredRoot?: string;
    readonly firstProbe?: number;
    readonly interop?: boolean;
    readonly certutil?: boolean;
    readonly desktop?: boolean;
    readonly windowsTemp?: string;
    readonly linuxTemp?: string;
  } = {},
) => {
  const paths = {
    interop: [join(sandbox, "WSLInterop")],
    certutil: join(sandbox, "certutil.exe"),
    powershell: join(sandbox, "powershell.exe"),
  };
  const caroot = join(sandbox, "mkcert");
  const stageDir = join(sandbox, "mapped-temp");
  if (options.interop !== false) await writeFile(join(sandbox, "WSLInterop"), "enabled\n");
  if (options.certutil !== false) await writeFile(paths.certutil, "");
  if (options.certutil !== false) await writeFile(paths.powershell, "");
  await mkdir(stageDir);
  let probe = options.firstProbe ?? 17;
  let desktop = options.desktop !== false;
  const runner: ProcessRunner["Service"] = {
    run: ({ cmd, args }) => {
      if (cmd === paths.powershell && args.includes("-Thumbprint")) {
        const line = probe === 0 ? "CurrentUser" : probe === 17 ? "missing" : "bad";
        return Effect.succeed(processResult(probe === 0 || probe === 17 ? 0 : probe, `${line}\n`));
      }
      if (cmd === paths.powershell) {
        return Effect.succeed(processResult(0, desktop ? "desktop\n" : "none\n"));
      }
      if (cmd === "cmd.exe" && args.join(" ") === "/c echo %TEMP%") {
        return Effect.succeed(processResult(0, `${options.windowsTemp ?? WINDOWS_TEMP}\r\n`));
      }
      if (cmd === "wslpath" && args[0] === "-u" && args[1] === WINDOWS_TEMP) {
        return Effect.succeed(processResult(0, `${options.linuxTemp ?? stageDir}\n`));
      }
      if (cmd === "wslpath" && args[0] === "-w") {
        return Effect.succeed(processResult(0, "\\\\wsl.localhost\\Ubuntu\\mkcert\\rootCA.pem\n"));
      }
      return Effect.die(new Error(`Unexpected process: ${cmd} ${args.join(" ")}`));
    },
    stream: () => Stream.die(new Error("Unexpected stream")),
    streamWithExit: () => Stream.die(new Error("Unexpected stream")),
  };
  const notices: string[] = [];
  const trust = makeWindowsTrust({ env: { PATH: "" }, platform: "linux", paths, processRunner: runner });
  const { plan } = makeWindowsStoreChange({
    trust,
    caroot: Effect.succeed(caroot),
    readRoot: () => Effect.succeed(options.plannedRoot === null ? undefined : (options.plannedRoot ?? rootA)),
    ensuredRoot: Effect.succeed({ caroot, root: options.ensuredRoot ?? rootA }),
  });
  const events = EventService.of({
    publish: ({ _tag }) =>
      Effect.suspend(() => {
        notices.push(_tag);
        return Effect.fail(new EventError({ message: "Unavailable sink", remediation: "Retry." }));
      }),
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.die("unused"),
    subscribeWithHistory: () => Effect.never,
    waitFor: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  });
  return {
    plan,
    stageDir,
    notices,
    events,
    certutil: paths.certutil,
    inspect: trust.inspect(caroot, rootA),
    setProbe: (code: number) => {
      probe = code;
    },
    setDesktop: (present: boolean) => {
      desktop = present;
    },
  };
};

const planned = async ({ plan, stageDir }: Awaited<ReturnType<typeof setup>>) => {
  const [proposal] = await Effect.runPromise(plan());
  if (proposal === undefined) throw new Error("Expected a Windows user-store proposal");
  const filename = proposal.change.steps[0].argv.at(-1);
  if (filename === undefined) throw new Error("The import must name its staged certificate");
  return { ...proposal, staged: join(stageDir, win32.basename(filename)) };
};

const noImport: HostChangeStepRunner = {
  run: () => Effect.die(new Error("The import step must not run")),
};
const digest = (root: string) => createHash("sha256").update(root).digest("hex");

test.each([
  { name: "the root is already trusted", options: { firstProbe: 0 } },
  { name: "powershell cannot determine whether the root is present", options: { firstProbe: 5 } },
  { name: "Windows has no desktop to approve the import", options: { desktop: false } },
  { name: "the root is unreadable", options: { plannedRoot: "not a certificate" } },
  { name: "WSL interop is missing", options: { interop: false } },
  { name: "certutil.exe is missing", options: { certutil: false } },
  { name: "the Windows temp path is not a drive path", options: { windowsTemp: "\\\\wsl.localhost\\tmp" } },
  { name: "the temp path did not map to a directory", options: { linuxTemp: "relative" } },
])("does not plan a Windows user-store import when $name", async ({ options }) => {
  const { plan } = await setup(options);
  expect(await Effect.runPromise(plan())).toEqual([]);
});

test("a fresh install declares a bounded unprivileged import of the staged Windows file", async () => {
  const fixture = await setup({ plannedRoot: null });
  const { change, staged } = await planned(fixture);
  expect(await readdir(fixture.stageDir)).toEqual([]);
  expect(change).toMatchObject({
    id: "ca-mkcert:trust-windows-user-store",
    stage: "ca",
    consent: "standard",
    persistent: false,
    requirement: "recommended",
    undo: { _tag: "none" },
    steps: [
      {
        id: "import",
        argv: [
          fixture.certutil,
          "-user",
          "-addstore",
          "Root",
          win32.join(WINDOWS_TEMP, win32.basename(staged)),
        ],
        privileged: false,
        timeoutMs: 180_000,
      },
    ],
  });
});

test.each([
  { name: "success", exitCode: 0, stderr: "", storesRoot: true, failureStep: undefined },
  {
    name: "denial",
    exitCode: 1,
    stderr: "The operation was canceled by the user",
    storesRoot: false,
    failureStep: "import",
  },
  {
    name: "timeout",
    exitCode: 127,
    stderr: "Timed out after 180000ms",
    storesRoot: false,
    failureStep: "import",
  },
  {
    name: "spawn failure",
    exitCode: 127,
    stderr: "Could not spawn certutil.exe",
    storesRoot: false,
    failureStep: "import",
  },
  { name: "false success", exitCode: 0, stderr: "", storesRoot: false, failureStep: undefined },
])("cleans up the staged root after $name", async ({ name, exitCode, stderr, storesRoot, failureStep }) => {
  const fixture = await setup({ plannedRoot: storesRoot ? null : rootA });
  const { apply, staged } = await planned(fixture);
  const outcome = await Effect.runPromise(
    Effect.result(
      apply({
        run: (step, options) =>
          Effect.gen(function* () {
            expect(step).toBe("import");
            expect(options?.stdin).toBeUndefined();
            expect(fixture.notices).toEqual(["message.info"]);
            expect(yield* Effect.promise(() => Bun.file(staged).text())).toBe(rootA);
            if (storesRoot) fixture.setProbe(0);
            return processResult(exitCode, "", stderr);
          }),
      }).pipe(Effect.provideService(EventService, fixture.events)),
    ),
  );
  expect(await readdir(fixture.stageDir)).toEqual([]);
  if (name === "success") {
    expect(outcome).toMatchObject(Result.succeed({ changed: true, facts: { sha256: digest(rootA) } }));
  } else {
    if (!Result.isFailure(outcome)) throw new Error("The failed import must not report success");
    const { failure } = outcome;
    if (failure._tag !== "HostChangeFailedError") throw failure;
    expect(failure.stepId).toBe(failureStep);
    expect((await Effect.runPromise(fixture.inspect))[0]?.state).toBe("untrusted");
  }
});

test("an interrupted import releases its staged file", async () => {
  const fixture = await setup();
  const { apply, staged } = await planned(fixture);
  const started = Deferred.makeUnsafe<void>();
  const fiber = Effect.runFork(
    apply({
      run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    }),
  );
  try {
    await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("2 seconds")));
    expect(await Bun.file(staged).text()).toBe(rootA);
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
  expect(await readdir(fixture.stageDir)).toEqual([]);
});

test("refuses the import when the desktop disappears before it runs", async () => {
  const fixture = await setup();
  const { apply } = await planned(fixture);
  fixture.setDesktop(false);

  expect(await Effect.runPromise(Effect.result(apply(noImport)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "HostChangeStaleError" },
  });
  expect(await readdir(fixture.stageDir)).toEqual([]);
});

test("a root rotation makes the bound plan stale before it writes a file", async () => {
  const fixture = await setup({ ensuredRoot: rootB });
  const { apply, change } = await planned(fixture);
  expect(change.details).toMatchObject({ sha256: digest(rootA) });
  expect(await Effect.runPromise(Effect.result(apply(noImport)))).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "HostChangeStaleError" },
  });
  expect(await readdir(fixture.stageDir)).toEqual([]);
});

test.each([
  { name: "a non-CA certificate", ensuredRoot: contract.certificate },
  { name: "a certificate mixed with private key material", ensuredRoot: `${rootA}\n${contract.privateKey}` },
])("refuses to stage $name on a fresh setup", async ({ ensuredRoot }) => {
  const fixture = await setup({ plannedRoot: null, ensuredRoot });
  const { apply } = await planned(fixture);
  const failure = await Effect.runPromise(Effect.flip(apply(noImport)));
  if (failure._tag !== "HostChangeFailedError") throw failure;
  expect(failure.stepId).toBeUndefined();
  expect(await readdir(fixture.stageDir)).toEqual([]);
});

test("a collision at the declared staging path fails setup without deleting the existing file", async () => {
  const fixture = await setup();
  const { apply, staged } = await planned(fixture);
  await writeFile(staged, "unrelated data");
  const failure = await Effect.runPromise(Effect.flip(apply(noImport)));
  if (failure._tag !== "HostChangeFailedError") throw failure;
  expect(failure.stepId).toBeUndefined();
  expect(await Bun.file(staged).text()).toBe("unrelated data");
});

test.each([
  { name: "trusted", code: 0, expected: Result.succeed({ changed: false }) },
  { name: "unknown", code: 5, expected: { _tag: "Failure", failure: { _tag: "HostChangeStaleError" } } },
])("rechecks the store at apply and stages nothing if it is now $name", async ({ code, expected }) => {
  const fixture = await setup({ plannedRoot: null });
  const { apply } = await planned(fixture);
  fixture.setProbe(code);
  const check = apply(noImport).pipe(Effect.provideService(EventService, fixture.events));
  const outcome = await Effect.runPromise(Effect.result(check));
  expect(outcome).toMatchObject(expected);
  expect(await readdir(fixture.stageDir)).toEqual([]);
  expect(fixture.notices).toEqual([]);
});
