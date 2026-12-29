import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { Effect } from "effect";
import { writeFileAtomicScoped } from "../../src/atomic.ts";
import {
  PrivateFileAccessError,
  type PrivateFileAccessOptions,
  PrivateFileAccessService,
} from "../../src/private-file-access.ts";

import {
  OWNER_ONLY_FILE_ACL_BODY,
  OWNER_ONLY_FILE_ACL_WORKER_SCRIPT,
  VERIFY_OWNER_ONLY_FILE_ACL_BODY,
} from "../../src/private-file-worker.ts";
import { applyEarlierDirectoryRule, windowsAccessRules } from "../../src/testing.ts";
import { nativeProcessRunner } from "../private-file-access.ts";
import { makeRecordingWorkerSpawn } from "../private-file-worker.ts";

const runWithAccess = <A>(
  options: PrivateFileAccessOptions,
  use: (access: typeof PrivateFileAccessService.Service) => Promise<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const access = yield* PrivateFileAccessService;
        return yield* Effect.promise(() => use(access));
      }).pipe(Effect.provide(PrivateFileAccessService.layerWithOptions(options))),
    ),
  ).catch((cause: unknown) => {
    // TEMPORARY value-file diagnostic (PR #4403): native tests run with
    // tracing on, but CI annotations show only the wrapped error message,
    // so surface the worker cause (kind and script exception type, never
    // a path beyond the one already named) in the failure itself.
    const debug = options.env?.LANDO_VALUE_FILE_DEBUG;
    if (
      (debug === "1" || debug === "worker") &&
      cause instanceof PrivateFileAccessError &&
      cause.cause instanceof Error
    ) {
      throw new Error(`${cause.message} [worker cause: ${cause.cause.message}]`);
    }
    throw cause;
  });

// TEMPORARY value-file diagnostic (PR #4295): native DACL tests run the
// worker with stage tracing on, so a CI failure annotation shows the
// operation, response id/ok, script error type, and parent error kind
// instead of only the wrapped PrivateFileAccessError. Assertions unchanged.
const nativeWorkerEnv = { ...process.env, LANDO_VALUE_FILE_DEBUG: "worker" };

describe("owner-only private file access", () => {
  test("passes an untrusted file path only as process data", async () => {
    // Given an injection-shaped Windows path and a recording process runner
    const path = "C:\\tmp\\'; Remove-Item C:\\important; '.json";
    const worker = makeRecordingWorkerSpawn();

    // When owner-only access is applied
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      (access) => access.enforce(path),
    );

    // Then the executable and script are fixed while the path travels only in the environment
    expect(worker.commands[0]?.[0]).toBe(
      win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );
    expect(worker.commands[0]?.join(" ")).not.toContain(path);
    expect(worker.requests).toEqual([{ id: "1", operation: "enforce", path }]);
    expect(OWNER_ONLY_FILE_ACL_BODY).toContain("SetAccessRuleProtection($true, $false)");
    expect(OWNER_ONLY_FILE_ACL_BODY).toContain("Write-FileAcl $path $acl");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[IO.File]::GetAccessControl($path, $accessSection)");
    // Directory reads request the Owner section too: the verify-directory
    // inherited probe compares the owner, which .NET returns only when the
    // section is asked for (the ACL cmdlet returned it implicitly).
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "[IO.Directory]::GetAccessControl($path, $directoryAccessSection)",
    );
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "$directoryAccessSection = $accessSection -bor [Security.AccessControl.AccessControlSections]::Owner",
    );
    // A still-inherited directory owned by its creator answers inherited
    // instead of a plain refusal, so staging recovery can tell a creator
    // that stopped before protecting the ACL from a widened one (#4409).
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "$creationOwners = @($sid.Value, $identity.Owner.Value)",
    );
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "$directoryAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -in $creationOwners",
    );
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain('"inherited":true');
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[IO.FileSystemAclExtensions]::GetAccessControl");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[Security.AccessControl.FileSecurity]::new()");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[Security.AccessControl.DirectorySecurity]::new()");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "[Security.AccessControl.FileSystemAccessRule]::new(",
    );
    // ACL work is .NET-only: on Windows x64 the worker spawned after the
    // parent consumed stdin to EOF hung before readiness with the ACL
    // cmdlet read as the only cmdlet in that span (PR #4455), so neither
    // ACL cmdlet nor the security module may come back.
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("Get-Acl");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("Set-Acl");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("Microsoft.PowerShell.Security");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "Add-Type -AssemblyName System.IO.FileSystem.AccessControl",
    );
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("WindowsIdentity]::GetCurrent()");
    // Persistent file-drop worker: requests are files in a per-worker
    // request directory, answers are JSON lines on stdout. PowerShell
    // never reads a request from a stream: after the parent consumed
    // its own stdin to EOF, PowerShell 5.1 on Windows x64 never
    // returned a request line from a stdin pipe or a loopback socket
    // (PR #4417 and predecessors), while stdout answers arrived and
    // native tests without stdin consumption passed. One-shot
    // processes were correct but too slow for the Windows guide shards
    // (PR #4429). No listener, no ReadLine; the token, request
    // directory, and parent pid ride in the environment.
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("$env:LANDO_PRIVATE_FILE_WORKER_TOKEN");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("$env:LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("$env:LANDO_PRIVATE_FILE_WORKER_PARENT_PID");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain(
      "[IO.Directory]::GetFiles($requestDir, 'request-*.json')",
    );
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[Threading.Thread]::Sleep(10)");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("[Console]::OpenStandardOutput()");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain("$workerWriter.AutoFlush = $true");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("[Console]::OpenStandardInput()");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("TcpListener");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain(".ReadLine()");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("Read-WorkerLine");
    // A refusal carries the script exception type name (never its
    // message, which can carry the path).
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).toContain('"error":"\' + $errorType');
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("[Console]::In");
    expect(OWNER_ONLY_FILE_ACL_WORKER_SCRIPT).not.toContain("[Console]::Out");
  });

  test("isolates Windows PowerShell 5.1 from parent PowerShell 7 modules", async () => {
    // Given a mixed-case inherited module path that puts PowerShell 7 first
    const worker = makeRecordingWorkerSpawn();
    let childEnv: Readonly<Record<string, string | undefined>> | undefined;
    const env = {
      SystemRoot: "D:\\Windows",
      pSmOdUlEpAtH:
        "D:\\Program Files\\PowerShell\\7\\Modules;D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
      LANDO_TEST_MARKER: "retained",
    };

    // When the Windows PowerShell 5.1 ACL worker starts
    await runWithAccess(
      {
        platform: "win32",
        arch: "x64",
        env,
        spawn: (command, options) => {
          childEnv = options.env;
          return worker.spawn(command, options);
        },
      },
      (access) => access.enforce("D:\\tmp\\private.json"),
    );

    // Then only the worker's built-in module path is used, without changing
    // the parent; the only additions are the worker wiring variables
    expect(childEnv?.LANDO_PRIVATE_FILE_WORKER_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
    const {
      LANDO_PRIVATE_FILE_WORKER_TOKEN: _token,
      LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR: _requestDir,
      LANDO_PRIVATE_FILE_WORKER_PARENT_PID: _parentPid,
      ...restEnv
    } = childEnv ?? {};
    expect(restEnv).toEqual({
      SystemRoot: "D:\\Windows",
      LANDO_TEST_MARKER: "retained",
      PSModulePath: "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    });
    expect(env.pSmOdUlEpAtH).toContain("PowerShell\\7\\Modules");
  });

  test("starts native pwsh for Windows ARM ACL work", async () => {
    // Given a Windows ARM host with Program Files
    const path = "D:\\tmp\\private.json";
    const worker = makeRecordingWorkerSpawn();

    // When owner-only access is applied
    await runWithAccess(
      {
        platform: "win32",
        arch: "arm64",
        env: { SystemRoot: "D:\\Windows", ProgramFiles: "D:\\Program Files" },
        executableExists: () => true,
        spawn: worker.spawn,
      },
      (access) => access.enforce(path),
    );

    // Then the worker is native pwsh, not emulated Windows PowerShell 5.1
    expect(worker.commands[0]?.[0]).toBe(win32.join("D:\\Program Files", "PowerShell", "7", "pwsh.exe"));
    expect(worker.requests).toEqual([{ id: "1", operation: "enforce", path }]);
  });

  test("keeps the parent module path for native Windows ARM pwsh", async () => {
    const worker = makeRecordingWorkerSpawn();
    let childEnv: Readonly<Record<string, string | undefined>> | undefined;
    const env = {
      SystemRoot: "D:\\Windows",
      ProgramFiles: "D:\\Program Files",
      pSmOdUlEpAtH: "D:\\Program Files\\PowerShell\\7\\Modules",
    };

    await runWithAccess(
      {
        platform: "win32",
        arch: "arm64",
        env,
        executableExists: () => true,
        spawn: (command, options) => {
          childEnv = options.env;
          return worker.spawn(command, options);
        },
      },
      (access) => access.enforce("D:\\tmp\\private.json"),
    );

    // The parent module path is retained; the only additions are the
    // worker wiring variables
    expect(childEnv?.LANDO_PRIVATE_FILE_WORKER_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
    const {
      LANDO_PRIVATE_FILE_WORKER_TOKEN: _token,
      LANDO_PRIVATE_FILE_WORKER_REQUEST_DIR: _requestDir,
      LANDO_PRIVATE_FILE_WORKER_PARENT_PID: _parentPid,
      ...restEnv
    } = childEnv ?? {};
    expect(restEnv).toEqual(env);
  });

  test("uses Windows PowerShell on Windows ARM without Program Files", async () => {
    const path = "D:\\tmp\\private.json";
    const worker = makeRecordingWorkerSpawn();
    await runWithAccess(
      {
        platform: "win32",
        arch: "arm64",
        env: { SystemRoot: "D:\\Windows" },
        spawn: worker.spawn,
      },
      (access) => access.enforce(path),
    );
    expect(worker.commands[0]?.[0]).toBe(
      win32.join("D:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    );
    expect(worker.requests).toEqual([{ id: "1", operation: "enforce", path }]);
  });

  test("reuses one Windows ACL process for sequential operations", async () => {
    // Given a recording Windows ACL process runner
    const worker = makeRecordingWorkerSpawn();

    // When two private-file operations run sequentially
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      async (access) => {
        await access.enforce("D:\\tmp\\first.json");
        await access.verify("D:\\tmp\\second.json");
      },
    );

    // Then one persistent PowerShell process serves both operations
    expect(worker.spawnCount()).toBe(1);
  });

  test("serializes concurrent Windows ACL operations", async () => {
    // Given a worker that records concurrent request handling
    let active = 0;
    let peak = 0;
    const worker = makeRecordingWorkerSpawn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active -= 1;
      return { kind: "response", ok: true };
    });

    // When private-file operations start concurrently
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      (access) => Promise.all([access.enforce("D:\\tmp\\first.json"), access.verify("D:\\tmp\\second.json")]),
    );

    // Then operations still run one at a time in the persistent process
    expect(peak).toBe(1);
    expect(worker.spawnCount()).toBe(1);
  });

  test("fails closed when PowerShell cannot verify the ACL", async () => {
    // Given a Windows ACL runner that reports failure
    const path = "C:\\tmp\\private.json";

    // When access restriction fails, then the typed failure names only the target path
    const worker = makeRecordingWorkerSpawn(() => ({ kind: "response", ok: false }));
    await expect(
      runWithAccess(
        { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
        (access) => access.enforce(path),
      ),
    ).rejects.toThrow(new PrivateFileAccessError(path).message);
  });

  test("names the worker exception type when PowerShell refuses", async () => {
    // Given a Windows ACL runner that refuses with an exception type name
    const path = "C:\\tmp\\private.json";
    const worker = makeRecordingWorkerSpawn(() => ({
      kind: "response",
      ok: false,
      error: "UnauthorizedAccessException",
    }));

    // When access restriction fails, then the cause names the type, not a path-bearing message
    const failure = await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      (access) => access.enforce(path),
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(failure).toBeInstanceOf(PrivateFileAccessError);
    expect((failure as PrivateFileAccessError).cause).toBeInstanceOf(Error);
    expect(((failure as PrivateFileAccessError).cause as Error).message).toBe(
      "Private file ACL worker rejected the request (UnauthorizedAccessException).",
    );
  });

  test("fails closed when the Windows system root is unavailable", async () => {
    // Given a Windows process environment without an absolute system root
    const worker = makeRecordingWorkerSpawn();

    // When access restriction is attempted, then execution is refused before spawning
    await expect(
      runWithAccess({ platform: "win32", env: {}, spawn: worker.spawn }, (access) =>
        access.enforce("D:\\tmp\\private.json"),
      ),
    ).rejects.toThrow(new PrivateFileAccessError("D:\\tmp\\private.json").message);
    expect(worker.spawnCount()).toBe(0);
  });

  test("verifies an existing ACL without mutating it", async () => {
    // Given a recording Windows process runner
    const worker = makeRecordingWorkerSpawn();

    // When an existing private file is verified
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      (access) => access.verify("D:\\tmp\\private.json"),
    );

    // Then the verifier command contains no ACL mutation
    expect(worker.requests[0]?.operation).toBe("verify");
    expect(VERIFY_OWNER_ONLY_FILE_ACL_BODY).not.toContain("SetAccessControl");
    expect(VERIFY_OWNER_ONLY_FILE_ACL_BODY).not.toContain("Set-Acl");
    expect(VERIFY_OWNER_ONLY_FILE_ACL_BODY).toContain("Read-FileAcl $path");
    expect(VERIFY_OWNER_ONLY_FILE_ACL_BODY).not.toContain("Write-FileAcl");
  });

  test("does not spawn PowerShell on non-Windows hosts", async () => {
    // Given a non-Windows platform and a runner that records calls
    const worker = makeRecordingWorkerSpawn();

    // When owner-only access is requested, then POSIX mode handling remains the only path
    await runWithAccess({ platform: "linux", env: {}, spawn: worker.spawn }, async (access) => {
      await access.enforce("/tmp/private.json");
      await access.verify("/tmp/private.json");
    });
    expect(worker.spawnCount()).toBe(0);
  });

  test("answers a refusal and keeps the worker for the next file", async () => {
    // Given a worker that refuses a missing file and accepts the next one
    const worker = makeRecordingWorkerSpawn(({ path }) => ({
      kind: "response",
      ok: path !== "D:\\tmp\\missing.json",
    }));

    // When a refused file is followed by a private one
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      async (access) => {
        const missing = "D:\\tmp\\missing.json";
        await expect(access.verify(missing)).rejects.toThrow(new PrivateFileAccessError(missing).message);
        await access.verify("D:\\tmp\\private.json");
      },
    );

    // Then the refusal did not kill the persistent worker
    expect(worker.spawnCount()).toBe(1);
  });

  test("does not replay a failed request and restarts for a later operation", async () => {
    // Given a worker that exits while handling the first request
    let requests = 0;
    const worker = makeRecordingWorkerSpawn(() => {
      requests += 1;
      return requests === 1 ? { kind: "exit", code: 1 } : { kind: "response", ok: true };
    });
    const failedPath = "D:\\tmp\\failed.json";
    const recoveredPath = "D:\\tmp\\recovered.json";

    // When the failed operation is followed by a new operation in the same scope
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      async (access) => {
        await expect(access.enforce(failedPath)).rejects.toThrow(
          new PrivateFileAccessError(failedPath).message,
        );
        await access.verify(recoveredPath);
      },
    );

    // Then the failed request was sent once and the later request used a replacement worker
    expect(worker.requests.map(({ path }) => path)).toEqual([failedPath, recoveredPath]);
    expect(worker.spawnCount()).toBe(2);
  });

  test("fails closed on a malformed worker response", async () => {
    // Given a worker that emits non-protocol stdout
    const worker = makeRecordingWorkerSpawn(() => ({ kind: "response", line: "not-json" }));
    const path = "D:\\tmp\\private.json";

    // When enforcement receives the malformed frame, then only the path-bearing error escapes
    await expect(
      runWithAccess(
        { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
        (access) => access.enforce(path),
      ),
    ).rejects.toThrow(new PrivateFileAccessError(path).message);
  });

  test("leaves no Windows ACL process behind when its Effect scope closes", async () => {
    // Given a scoped private-file service with an active worker
    const worker = makeRecordingWorkerSpawn();

    // When the service scope closes after a successful operation
    await runWithAccess(
      { platform: "win32", arch: "x64", env: { SystemRoot: "D:\\Windows" }, spawn: worker.spawn },
      (access) => access.enforce("D:\\tmp\\private.json"),
    );

    // Then the persistent process was killed and reaped at scope close
    expect(worker.spawnCount()).toBe(1);
    expect(worker.killCount()).toBe(1);
  });

  test.skipIf(process.platform !== "win32")(
    "applies and verifies an owner-only DACL with native Windows PowerShell",
    async () => {
      // Given an exclusively created empty file on a native Windows host
      const dir = await mkdtemp(join(tmpdir(), "lando-private-acl-"));
      const path = join(dir, "private [file].json");
      const handle = await open(path, "wx", 0o600);
      await handle.close();
      try {
        // When the production ACL helper restricts and verifies the file
        await runWithAccess({ platform: "win32", env: nativeWorkerEnv }, async (access) => {
          await access.enforce(path);
          await access.verify(path);
        });

        // Then the fixed PowerShell verifier completed successfully
        expect(await Bun.file(path).exists()).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test.skipIf(process.platform !== "win32")(
    "rejects a native Unicode atomic private file after its DACL is independently widened",
    async () => {
      // Given a natively enforced private file whose DACL is then widened to Everyone read access
      const dir = await mkdtemp(join(tmpdir(), "lando-private-acl-café-資料-😀-"));
      const path = join(dir, "秘密-é-🔒.json");
      try {
        await runWithAccess({ platform: "win32", env: nativeWorkerEnv }, async (access) => {
          await Effect.runPromise(
            writeFileAtomicScoped(path, "private payload", {
              mode: 0o600,
              privateFileAccess: access.enforce,
            }),
          );
          await access.verify(path);
          expect(await Bun.file(path).text()).toBe("private payload");
          const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
          if (systemRoot === undefined) throw new Error("native Windows system root is unavailable");
          const tamper = await Effect.runPromise(
            nativeProcessRunner.run({
              cmd: win32.join(systemRoot, "System32", "icacls.exe"),
              args: [path, "/grant", "*S-1-1-0:R"],
            }),
          );
          expect(tamper.exitCode).toBe(0);

          // When the production verifier inspects the widened DACL, then it fails closed
          await expect(access.verify(path)).rejects.toThrow(new PrivateFileAccessError(path).message);
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});

test.skipIf(process.platform !== "win32")(
  "private snapshot directories pass their owner-only ACL to descendants and reject widening",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-private-tree-"));
    const dir = join(root, "snapshot.git");
    const objects = join(dir, "objects");
    const file = join(objects, "fixture-object");
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    if (systemRoot === undefined) throw new Error("native Windows system root is unavailable");
    try {
      await mkdir(dir);
      await runWithAccess({ platform: "win32", env: nativeWorkerEnv }, async (access) => {
        await expect(access.verify(dir, "directory")).rejects.toThrow(
          new PrivateFileAccessError(dir).message,
        );
        await access.enforce(dir, "directory");
        await access.verify(dir, "directory");
        await mkdir(objects);
        await writeFile(file, "synthetic object");
        await access.verify(dir, "directory");
        const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const expected = [
          "$ErrorActionPreference = 'Stop'",
          "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
          "foreach ($path in @($env:LANDO_TEST_ACL_DIRECTORY, $env:LANDO_TEST_ACL_FILE)) {",
          "  $rules = @((Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))",
          "  if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid -or -not $rules[0].IsInherited) { exit 1 }",
          "}",
        ].join("\n");
        const proof = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-Command", expected], {
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"),
            ),
            PSModulePath: win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules"),
            LANDO_TEST_ACL_DIRECTORY: objects,
            LANDO_TEST_ACL_FILE: file,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proof.exitCode, proof.stderr.toString()).toBe(0);

        const widened = await Effect.runPromise(
          nativeProcessRunner.run({
            cmd: win32.join(systemRoot, "System32", "icacls.exe"),
            args: [dir, "/grant", "*S-1-1-0:(OI)(CI)(R)"],
          }),
        );
        expect(widened.exitCode).toBe(0);
        await expect(access.verify(dir, "directory")).rejects.toThrow(
          new PrivateFileAccessError(dir).message,
        );
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(process.platform !== "win32")(
  "a directory gets the inherited rule without being named one, and can be enforced again",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-private-directory-"));
    const dir = join(root, "run");
    const child = join(dir, "container");
    const rules = () => ({ dir: windowsAccessRules(dir), child: windowsAccessRules(child) });
    try {
      await mkdir(child, { recursive: true });
      // Given the rule an earlier Lando gave directories.
      applyEarlierDirectoryRule(dir);
      await runWithAccess({ platform: "win32", env: nativeWorkerEnv }, async (access) => {
        const before = rules();
        // Then it still counts as private, but not as a directory whose entries are.
        await access.verify(dir);
        await expect(access.verify(dir, "directory")).rejects.toThrow(
          new PrivateFileAccessError(dir).message,
        );
        // When it is enforced, and enforced again.
        await access.enforce(dir);
        await access.enforce(dir);
        // Then its entries, which nobody could open, are usable again.
        await access.verify(dir, "directory");
        expect({ before, after: rules() }).toEqual({
          before: { dir: [":(F)"], child: [] },
          after: { dir: [":(OI)(CI)(F)"], child: [":(I)(OI)(CI)(F)"] },
        });
        await writeFile(join(child, "file"), "x");
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
