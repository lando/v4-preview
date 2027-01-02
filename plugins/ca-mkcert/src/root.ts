/** Locating, reading and creating the shared mkcert root in `CAROOT`. */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { type CaError, isErrnoCode } from "@lando/sdk/errors";
import type { CaRootCertificate } from "@lando/sdk/services";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { Effect } from "effect";

import { mkcertCaRoot } from "./caroot-location.ts";
import type { HostEnv } from "./homebrew-trust.ts";
import type { IssueInto } from "./issuance.ts";
import { type MkcertContext, SETUP_REMEDIATION, caError } from "./mkcert-command.ts";
import { MKCERT_TOOL_VERSION, readInstalledMkcertStatus } from "./provision.ts";

const ROOT_FILE = "rootCA.pem";

const readRootFile = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  });

export const makeMkcertRoot = (
  { binDir, platform, arch, binary, privateFileAccess }: MkcertContext,
  env: HostEnv,
  issueInto: IssueInto,
  hostTrustsPem: (pem: string) => boolean,
) => {
  const caRoot: Effect.Effect<string, CaError> = Effect.suspend(() => {
    const dir = mkcertCaRoot(platform, env);
    return dir === undefined
      ? Effect.fail(
          caError("mkcert has no directory for the local CA.", {
            remediation: `Set ${platform === "win32" ? "LOCALAPPDATA" : "HOME"} or CAROOT, then run \`lando setup\`.`,
          }),
        )
      : Effect.succeed(dir);
  });

  const requireBinary = Effect.gen(function* () {
    const installed = yield* Effect.promise(() => readInstalledMkcertStatus(binDir, platform, arch));
    if (!installed.isCurrent) {
      return yield* Effect.fail(
        caError(`mkcert ${MKCERT_TOOL_VERSION} is not installed at ${binary}.`, {
          remediation: SETUP_REMEDIATION,
        }),
      );
    }
  });

  const readRoot = (caroot: string) => {
    const path = join(caroot, ROOT_FILE);
    return Effect.tryPromise({
      try: () => readRootFile(path),
      catch: (cause) => caError(`Failed to read the mkcert local CA at ${path}.`, { cause }),
    });
  };

  /** The root and its directory; fails when setup has not created the root yet. */
  const currentRoot = Effect.gen(function* () {
    yield* requireBinary;
    const caroot = yield* caRoot;
    const certificate = yield* readRoot(caroot);
    if (certificate === undefined) {
      return yield* Effect.fail(
        caError(`mkcert has no local CA in ${caroot}.`, { remediation: SETUP_REMEDIATION }),
      );
    }
    return { caroot, root: { certificate, trusted: hostTrustsPem(certificate) } satisfies CaRootCertificate };
  });

  /** Create the shared root when `CAROOT` has none and return its PEM; an existing root is never replaced. */
  const ensureRoot = Effect.fn("Mkcert.ensureRoot")(function* (caroot: string) {
    yield* Effect.tryPromise({
      try: () => mkdir(caroot, { recursive: true, mode: 0o700 }),
      catch: (cause) => caError(`Failed to create the mkcert CA directory ${caroot}.`, { cause }),
    });
    const createWhenMissing = Effect.gen(function* () {
      const existing = yield* readRoot(caroot);
      if (existing !== undefined) return existing;
      // Any issuing run creates the root; the throwaway leaf goes away with its temporary directory.
      yield* issueInto(caroot, ["localhost"], async () => undefined);
      const created = yield* readRoot(caroot);
      if (created === undefined) {
        return yield* Effect.fail(caError(`mkcert did not create a local CA in ${caroot}.`));
      }
      return created;
    });
    return yield* withAdvisoryLockUsing(privateFileAccess, {
      wait: "operation",
      resource: "the local certificate authority",
    })(join(caroot, "lando-root"), "mkcert-root", createWhenMissing).pipe(
      mapFailures((cause) =>
        cause._tag === "CaError"
          ? cause
          : caError(`Failed to lock the mkcert CA directory ${caroot}.`, {
              cause,
              remediation: `${cause.remediation} Then run \`lando setup\` again.`,
            }),
      ),
    );
  });

  return { caRoot, currentRoot, ensureRoot, readRoot };
};
