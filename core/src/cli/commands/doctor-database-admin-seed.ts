import { formatPermissionMode } from "@lando/paths/private-write";
import { PathsService } from "@lando/sdk/services";
import {
  type DatabaseAdminSeedRootEvaluation,
  databaseAdminSeedRemedy,
  evaluateDatabaseAdminSeedRoot,
  resolveDatabaseAdminSeedLocation,
} from "@lando/state-store/database-admin-seed-policy";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

const CHECK = "database-admin-seed-root";

export interface DatabaseAdminSeedRootDoctorOptions {
  /** Test seams; production reads the host and the resolved Lando roots. */
  readonly platform?: NodeJS.Platform;
  readonly host?: DatabaseAdminSeedRootEvaluation["host"];
  readonly userDataRoot?: string;
  readonly access?: DatabaseAdminSeedRootEvaluation["access"];
}

/**
 * Read-only preflight of the database administrator seed's data root using the same evaluator
 * the seed writer runs. It creates nothing, takes no locks, and never reads seed bytes.
 */
export const databaseAdminSeedRootDoctor = Effect.fn("Doctor.databaseAdminSeedRoot")(function* (
  redact: (text: string) => string,
  options: DatabaseAdminSeedRootDoctorOptions = {},
): Effect.fn.Return<readonly DoctorFinding[], never, PathsService> {
  const paths = yield* PathsService;
  const root = options.userDataRoot ?? paths.roots.userDataRoot;
  const platform = options.platform ?? process.platform;
  let access = options.access ?? Option.getOrUndefined(yield* Effect.serviceOption(PrivateFileAccessService));
  if (access === undefined && platform === "win32") {
    access = Option.getOrUndefined(
      yield* Effect.serviceOption(PrivateFileAccessService).pipe(
        Effect.provide(PrivateFileAccessService.layer),
      ),
    );
  }
  const refusal = yield* Effect.promise(() =>
    evaluateDatabaseAdminSeedRoot({
      userDataRoot: root,
      mode: "auto",
      platform,
      ...(options.host === undefined ? {} : { host: options.host }),
      ...(access === undefined ? {} : { access }),
    }),
  );
  if (refusal === undefined) {
    const { root: effectiveRoot } = resolveDatabaseAdminSeedLocation(root, platform);
    return [passCheckNamed({ name: CHECK, context: { path: redact(effectiveRoot) } })];
  }
  const path = redact(refusal.path);
  const mode = refusal.mode === undefined ? undefined : formatPermissionMode(refusal.mode);
  const remedy = databaseAdminSeedRemedy({ reason: refusal.reason, path });
  const seedNote = refusal.seedExists === true ? " Do not replace an existing seed." : "";
  return [
    warnCheck({
      name: CHECK,
      subject: path,
      recovery: "manual",
      context: {
        reason: refusal.reason,
        path,
        ...(mode === undefined ? {} : { mode }),
      },
      solutions: [
        {
          kind: "manual",
          description: `${remedy}${seedNote}`,
        },
      ],
    }),
  ];
});
