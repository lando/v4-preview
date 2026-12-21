import { lstat, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { Effect, Schema } from "effect";

const OwnershipMismatch = Schema.Struct({
  path: Schema.String,
  uid: Schema.Number,
  gid: Schema.Number,
});
type OwnershipMismatch = typeof OwnershipMismatch.Type;

export class ScenarioOwnershipError extends Schema.TaggedError<ScenarioOwnershipError>()(
  "ScenarioOwnershipError",
  {
    hostUid: Schema.Number,
    offenders: Schema.Array(OwnershipMismatch),
    message: Schema.String,
    remediation: Schema.String,
  },
) {}

const offenderLimit = 20;

const remediation =
  "Run the process as the project user or fix its user: setting. See docs/guides/services/file-ownership.mdx.";

export const isPermissionDenied = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");

export const findScenarioOwnershipMismatches = async (
  root: string,
  expectedUid: number,
): Promise<readonly OwnershipMismatch[]> => {
  const offenders: OwnershipMismatch[] = [];
  const visit = async (path: string): Promise<void> => {
    const stat = await lstat(path);
    if (stat.uid !== expectedUid) {
      offenders.push({ path: relative(root, path) || ".", uid: stat.uid, gid: stat.gid });
    }
    if (offenders.length === offenderLimit || !stat.isDirectory()) return;
    try {
      for (const name of await readdir(path)) {
        await visit(join(path, name));
        if (offenders.length === offenderLimit) return;
      }
    } catch (error) {
      // A foreign-owned directory may deny traversal; its own mismatch is already recorded.
      if (stat.uid === expectedUid || !isPermissionDenied(error)) throw error;
    }
  };
  await visit(root);
  return offenders;
};

export const checkScenarioOwnership = (root: string) => {
  if (process.platform !== "linux" || process.getuid === undefined) return Effect.void;
  const hostUid = process.getuid();
  return Effect.tryPromise(() => findScenarioOwnershipMismatches(root, hostUid)).pipe(
    Effect.flatMap((offenders) =>
      offenders.length === 0
        ? Effect.void
        : Effect.fail(
            new ScenarioOwnershipError({
              hostUid,
              offenders,
              message: [
                `Scenario paths not owned by host UID ${hostUid}:`,
                ...offenders.map(({ path, uid, gid }) => `  ${JSON.stringify(path)} (${uid}:${gid})`),
                ...(offenders.length === offenderLimit ? ["  More paths may have incorrect ownership."] : []),
                "A service process wrote files as a user other than the project user.",
                remediation,
              ].join("\n"),
              remediation,
            }),
          ),
    ),
  );
};
