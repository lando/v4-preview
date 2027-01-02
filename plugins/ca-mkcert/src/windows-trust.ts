/**
 * The Windows certificate store as seen from WSL. Edge and Chrome on Windows read it, not the Linux
 * stores. Inspection through WSL interop is read-only; setup may separately plan an import
 * into the Windows user store.
 */
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { TrustStoreStatus } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";

import type { HostEnv } from "./homebrew-trust.ts";
import { sha1Hex } from "./host-trust.ts";
import { PROBE_TIMEOUT_MS } from "./system-trust.ts";
import {
  DESKTOP_PROBE,
  WSL_POWERSHELL,
  parseDesktop,
  parseWindowsStoreHit,
  powershellArgs,
  thumbprintProbeArgs,
} from "./windows-store-probe.ts";

export interface WindowsTrustPaths {
  /** Files whose presence means WSL can run Windows programs. */
  readonly interop: ReadonlyArray<string>;
  /** Where `certutil.exe` lives when it is not on PATH. */
  readonly certutil: string;
  /** Where `powershell.exe` lives when it is not on PATH. */
  readonly powershell: string;
}

export const WSL_WINDOWS_TRUST_PATHS: WindowsTrustPaths = {
  interop: ["/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late"],
  certutil: "/mnt/c/Windows/System32/certutil.exe",
  powershell: WSL_POWERSHELL,
};

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const STORE = {
  id: "windows",
  name: "Windows certificate store (Edge, Chrome, Firefox)",
  location: "CurrentUser\\Root",
};

const LOCATION = {
  CurrentUser: STORE.location,
  LocalMachine: "LocalMachine\\Root",
} as const;

const INTEROP_REMEDIATION =
  "Make sure WSL can run Windows programs (interop is enabled and `certutil.exe` is reachable), then run `lando doctor`.";

type WindowsStoreProbe =
  | { readonly state: "trusted"; readonly location: string }
  | { readonly state: "missing" }
  | {
      readonly state: "unknown";
      readonly reason: "interop-unavailable" | "inspection-failed";
      readonly detail: string;
    };

export interface WindowsTrustOptions {
  readonly processRunner: Context.Service.Shape<typeof ProcessRunner>;
  readonly env: HostEnv;
  readonly platform: string;
  readonly paths: WindowsTrustPaths;
}

export const makeWindowsTrust = ({ processRunner, env, platform, paths }: WindowsTrustOptions) => {
  const run = (cmd: string, args: ReadonlyArray<string>) =>
    processRunner.run({ cmd, args, timeoutMs: PROBE_TIMEOUT_MS }).pipe(Effect.result);

  const locate = Effect.promise(async () => {
    if (platform !== "linux") return undefined;
    const interop = await Promise.all(paths.interop.map(exists));
    if (!interop.includes(true)) return undefined;
    return {
      certutil:
        Bun.which("certutil.exe", { PATH: env.PATH ?? "" }) ??
        ((await exists(paths.certutil)) ? paths.certutil : null),
      powershell:
        Bun.which("powershell.exe", { PATH: env.PATH ?? "" }) ??
        ((await exists(paths.powershell)) ? paths.powershell : null),
    };
  });

  const probe = Effect.fnUntraced(function* (
    powershell: string | null,
    root: string,
  ): Effect.fn.Return<WindowsStoreProbe> {
    if (powershell === null) {
      return {
        state: "unknown",
        reason: "interop-unavailable",
        detail: `Lando could not find powershell.exe on PATH or at ${paths.powershell}.`,
      };
    }
    const sha1 = sha1Hex(root);
    if (sha1 === undefined) {
      return {
        state: "unknown",
        reason: "inspection-failed",
        detail:
          "Lando could not read trust in the Windows Root stores: the local CA is not a readable certificate.",
      };
    }
    const ran = yield* run(powershell, thumbprintProbeArgs(sha1));
    if (Result.isFailure(ran)) {
      return {
        state: "unknown",
        reason: "interop-unavailable",
        detail: `Lando could not run powershell.exe: ${ran.failure.message}`,
      };
    }
    const hit = parseWindowsStoreHit(ran.success.exitCode, ran.success.stdout);
    if (hit === "CurrentUser" || hit === "LocalMachine") {
      return { state: "trusted", location: LOCATION[hit] };
    }
    if (hit === "missing") return { state: "missing" };
    return {
      state: "unknown",
      reason: "inspection-failed",
      detail: `Lando could not read the Windows Root stores: powershell.exe exited with code ${ran.success.exitCode}.`,
    };
  });

  const hasDesktop = Effect.fnUntraced(function* (powershell: string): Effect.fn.Return<boolean> {
    const ran = yield* run(powershell, powershellArgs(DESKTOP_PROBE));
    return Result.isSuccess(ran) && parseDesktop(ran.success.exitCode, ran.success.stdout);
  });

  const tempDirectory = Effect.gen(function* () {
    const read = yield* run("cmd.exe", ["/c", "echo", "%TEMP%"]);
    if (Result.isFailure(read) || read.success.exitCode !== 0) return undefined;
    const windows = read.success.stdout.trim();
    // Only a drive path is suitable for the import; never stage through a WSL UNC path.
    if (!/^[A-Z]:\\/iu.test(windows) || /[\r\n]/u.test(windows)) return undefined;
    const converted = yield* run("wslpath", ["-u", windows]);
    if (Result.isFailure(converted) || converted.success.exitCode !== 0) return undefined;
    const linux = converted.success.stdout.trim();
    if (!isAbsolute(linux) || /[\r\n]/u.test(linux)) return undefined;
    const directory = yield* Effect.result(Effect.tryPromise(() => stat(linux)));
    return Result.isSuccess(directory) && directory.success.isDirectory() ? { windows, linux } : undefined;
  });

  /** A non-elevated command the user can paste into Windows PowerShell. */
  const remediation = Effect.fnUntraced(function* (caroot: string) {
    const pem = join(caroot, "rootCA.pem");
    const converted = yield* run("wslpath", ["-w", pem]);
    const windowsPath =
      Result.isSuccess(converted) && converted.success.exitCode === 0 ? converted.success.stdout.trim() : "";
    const command = (path: string) => `certutil -user -addstore Root '${path.replaceAll("'", "''")}'`;
    return windowsPath.length > 0
      ? `In Windows PowerShell, run \`${command(windowsPath)}\` and approve the prompt, then run \`lando doctor\`.`
      : `Copy ${pem} to Windows, then in Windows PowerShell run \`${command("<copied rootCA.pem>")}\` and approve the prompt, then run \`lando doctor\`.`;
  });

  return {
    locate,
    probe,
    hasDesktop,
    tempDirectory,
    remediation,
    /** The Windows store's view of `root` when running under WSL; no row elsewhere. Reads only. */
    inspect: Effect.fn("WindowsTrust.inspect")(function* (
      caroot: string,
      root: string,
    ): Effect.fn.Return<ReadonlyArray<TrustStoreStatus>> {
      const located = yield* locate;
      if (located === undefined) return [];
      const status = yield* probe(located.powershell, root);
      switch (status.state) {
        case "trusted":
          return [{ ...STORE, ...status }];
        case "unknown":
          return [{ ...STORE, ...status, remediation: INTEROP_REMEDIATION }];
        case "missing":
          return [
            {
              ...STORE,
              state: "untrusted",
              reason: "missing",
              detail: "Neither the Windows user nor machine Root store holds the local CA.",
              remediation: yield* remediation(caroot),
            },
          ];
        default: {
          const exhaustive: never = status;
          return exhaustive;
        }
      }
    }),
  };
};
