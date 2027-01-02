import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { causeMessage } from "@lando/sdk/errors";
import type { ProcessResult, ProcessRunner } from "@lando/sdk/services";
import { type Context, Effect, Result } from "effect";

import { caError } from "./mkcert-command.ts";
import type { DatabaseFiles } from "./nss-store.ts";

/** NSS loads libraries named in pkcs11.txt, which a sandboxed browser can write. Never expose it. */
const withDatabaseView = <A, E>(files: DatabaseFiles, use: (view: string) => Effect.Effect<A, E>) => {
  const attempt = <T>(step: () => Promise<T>) =>
    Effect.tryPromise({
      try: step,
      catch: (cause) =>
        caError(`Cannot prepare a temporary NSS database view: ${causeMessage(cause)}`, { cause }),
    });
  return Effect.acquireUseRelease(
    attempt(() => mkdtemp(join(tmpdir(), "lando-nss-"))),
    (view) =>
      attempt(() =>
        Promise.all([
          symlink(files.cert9, join(view, "cert9.db")),
          symlink(files.key4, join(view, "key4.db")),
        ]),
      ).pipe(Effect.andThen(use(view))),
    (view) =>
      Effect.tryPromise(() => rm(view, { recursive: true, force: true })).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(`Unable to remove temporary directory ${view}: ${cause.message}`),
        ),
      ),
  );
};

type NssWriteRequest = {
  readonly nickname: string;
  readonly timeoutMs: number;
} & ({ readonly kind: "add"; readonly root: string } | { readonly kind: "delete" });

export const makeNssWriter =
  (processRunner: Context.Service.Shape<typeof ProcessRunner>) =>
  (binary: string, files: DatabaseFiles, request: NssWriteRequest) =>
    withDatabaseView(
      files,
      Effect.fnUntraced(function* (view: string) {
        let args: readonly [command: "-A" | "-D", ...string[]];
        switch (request.kind) {
          case "add": {
            // Import the verified PEM even if rootCA.pem changes while the command runs.
            const path = join(view, "rootCA.pem");
            const root = request.root;
            yield* Effect.tryPromise({
              try: () => writeFile(path, root, { mode: 0o600 }),
              catch: (cause) => caError("Cannot stage the verified NSS certificate.", { cause }),
            });
            args = ["-A", "-t", "C,,", "-n", request.nickname, "-i", path];
            break;
          }
          case "delete":
            args = ["-D", "-n", request.nickname];
            break;
          default: {
            const exhaustive: never = request;
            return exhaustive;
          }
        }
        return yield* processRunner
          .run({
            cmd: binary,
            // Closing stdin alone doesn't prevent certutil from prompting on /dev/tty.
            args: [args[0], "-d", `sql:${view}`, "-f", "/dev/null", ...args.slice(1)],
            // New NSS defaults to a record that older browsers cannot read.
            env: { NSS_TRUST_TYPE: "NSS" },
            stdin: "",
            timeoutMs: request.timeoutMs,
          })
          // Callers run this uninterruptibly, so only this timeout can stop certutil, never Ctrl-C.
          .pipe(Effect.interruptible, Effect.timeout(request.timeoutMs + 100));
      }),
    ).pipe(
      Effect.result,
      Effect.map(
        (ran): ProcessResult =>
          Result.isSuccess(ran) ? ran.success : { exitCode: -1, stdout: "", stderr: ran.failure.message },
      ),
    );
