import { realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { isErrnoCode } from "@lando/sdk/errors";
import type { HostPlatform } from "@lando/sdk/schema";
import { Effect, Result } from "effect";

import type { HostEnv } from "./homebrew-trust.ts";

const set = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/** The directory mkcert v1.4.4 uses as `CAROOT` (`getCAROOT`), or `undefined` when it has none. */
export const mkcertCaRoot = (platform: HostPlatform, env: HostEnv): string | undefined => {
  const explicit = set(env.CAROOT);
  if (explicit !== undefined) return explicit;
  if (platform === "win32") {
    const local = set(env.LOCALAPPDATA ?? env.LocalAppData);
    return local === undefined ? undefined : win32.join(local, "mkcert");
  }
  const xdg = set(env.XDG_DATA_HOME);
  if (xdg !== undefined) return posix.join(xdg, "mkcert");
  const home = set(env.HOME);
  if (home === undefined) return undefined;
  return platform === "darwin"
    ? posix.join(home, "Library", "Application Support", "mkcert")
    : posix.join(home, ".local", "share", "mkcert");
};

/** An existing CAROOT is shared, even when it doesn't contain a readable CA. */
export const protectedMkcertPaths = Effect.fn("LocalCa.protectedPaths")(function* (
  platform: HostPlatform,
  env: HostEnv,
) {
  const caroot = mkcertCaRoot(platform, env);
  if (caroot === undefined) return { _tag: "paths", paths: [] } as const;
  const resolved = yield* Effect.result(
    Effect.tryPromise({ try: () => realpath(caroot), catch: (cause) => cause }),
  );
  if (Result.isSuccess(resolved)) return { _tag: "paths", paths: [resolved.success] } as const;
  if (isErrnoCode(resolved.failure, "ENOENT")) return { _tag: "paths", paths: [] } as const;
  return {
    _tag: "unresolved",
    message: `Lando could not resolve the shared mkcert CAROOT at ${caroot}.`,
    remediation: "Make CAROOT accessible outside the Lando roots, then rerun `lando uninstall --purge`.",
  } as const;
});
