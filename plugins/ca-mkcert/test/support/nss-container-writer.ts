import { copyFile, mkdtemp, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessResult, ProcessRunner, ProcessSpawnOptions } from "@lando/sdk/services";
import { type Context, Effect, Stream } from "effect";

export type NssContainerExec = (args: ReadonlyArray<string>) => Promise<ProcessResult>;

// Mirror the writer's two links and optional PEM snapshot under the bind-mounted fixture root.
// A foreground timeout lets certutil reach the TTY rather than stopping on SIGTTIN.
export const containerWriter = (
  exec: NssContainerExec,
  root: string,
): Context.Service.Shape<typeof ProcessRunner> => ({
  run: ({ args, env }: ProcessSpawnOptions) =>
    Effect.promise(async () => {
      const dir = args[2]?.replace(/^sql:/u, "") ?? "";
      const view = await mkdtemp(join(root, "certutil-view-"));
      try {
        for (const file of ["cert9.db", "key4.db"]) {
          await symlink(await readlink(join(dir, file)), join(view, file));
        }
        const input = args.indexOf("-i");
        const pem = input === -1 ? undefined : args[input + 1];
        const snapshot = join(view, "rootCA.pem");
        if (pem !== undefined) await copyFile(pem, snapshot);
        const visible = args.map((arg, index) => {
          if (index === 2) return `sql:${view}`;
          if (pem !== undefined && index === input + 1) return snapshot;
          return arg;
        });
        return await exec([
          "timeout",
          "--foreground",
          "--kill-after=1s",
          "5s",
          "certutil",
          ...(env?.NSS_TRUST_TYPE === "NSS" ? visible : ["unsupported-trust-mode"]),
        ]);
      } finally {
        await rm(view, { recursive: true, force: true });
      }
    }),
  stream: () => Stream.die("unused"),
  streamWithExit: () => Stream.die("unused"),
});
