import { formatPermissionMode } from "@lando/paths/private-write";
import { type HostChangeProposal, PathsService } from "@lando/sdk/services";
import {
  type DatabaseAdminSeedRootEvaluation,
  databaseAdminSeedRemedy,
  evaluateDatabaseAdminSeedRoot,
  resolveDatabaseAdminSeedLocation,
} from "@lando/state-store/database-admin-seed-policy";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import {
  deferRootPrivacyDoctorFix,
  planDoctorRootPrivacyTarget,
  rootPrivacySolutionDescription,
} from "../host-changes/root-privacy-doctor";
import { landoInvocationPrefix } from "../lando-invocation-prefix";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";
import type { DoctorSectionRun } from "./doctor-host-fix";

const CHECK = "database-admin-seed-root";

export interface DatabaseAdminSeedRootDoctorOptions {
  /** Test seams; production reads the host and the resolved Lando roots. */
  readonly platform?: NodeJS.Platform;
  readonly host?: DatabaseAdminSeedRootEvaluation["host"];
  readonly userDataRoot?: string;
  readonly access?: DatabaseAdminSeedRootEvaluation["access"];
  readonly fix?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly invocation?: ReadonlyArray<string>;
  readonly uid?: number;
}

/**
 * Read-only preflight of the database administrator seed's data root using the same evaluator
 * the seed writer runs; creates nothing, takes no locks, and never reads seed bytes. A refusal of
 * a platform-default Lando directory the privacy repair covers offers that repair, and `--fix`
 * returns it as a deferred host change.
 */
export const databaseAdminSeedRootDoctor = Effect.fn("Doctor.databaseAdminSeedRoot")(function* (
  redact: (text: string) => string,
  options: DatabaseAdminSeedRootDoctorOptions = {},
): Effect.fn.Return<DoctorSectionRun, never, PathsService> {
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
  const env = options.env ?? (yield* CliInvocation).env;
  const invocation = options.invocation ?? landoInvocationPrefix(process.execPath, process.argv);
  const uid = options.uid ?? process.getuid?.();

  const evaluate = Effect.fnUntraced(function* (): Effect.fn.Return<
    { readonly checks: ReadonlyArray<DoctorFinding>; readonly proposal?: HostChangeProposal },
    never
  > {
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
      return {
        checks: [passCheckNamed({ name: CHECK, context: { path: redact(effectiveRoot) } })],
      };
    }
    const path = redact(refusal.path);
    const mode = refusal.mode === undefined ? undefined : formatPermissionMode(refusal.mode);
    const remedy = databaseAdminSeedRemedy({ reason: refusal.reason, path });
    const seedNote = refusal.seedExists === true ? " Do not replace an existing seed." : "";
    const plan = yield* planDoctorRootPrivacyTarget({
      paths,
      targetPath: refusal.path,
      uid,
      env,
      invocation,
      ...(options.host === undefined ? {} : { host: options.host }),
    });
    const proposal = plan?.proposal;
    const offered = proposal !== undefined;
    return {
      checks: [
        warnCheck({
          name: CHECK,
          subject: path,
          recovery: offered ? "automatic" : "manual",
          context: {
            reason: refusal.reason,
            path,
            ...(mode === undefined ? {} : { mode }),
          },
          solutions: [
            {
              kind: "manual",
              description: rootPrivacySolutionDescription(`${remedy}${seedNote}`, offered),
            },
          ],
        }),
      ],
      ...(proposal === undefined ? {} : { proposal }),
    };
  });

  const first = yield* evaluate();
  if (options.fix !== true || first.proposal === undefined) return { checks: first.checks };
  return {
    checks: first.checks,
    fixes: [
      yield* deferRootPrivacyDoctorFix({
        check: CHECK,
        proposal: first.proposal,
        redact,
        recheck: evaluate().pipe(Effect.map(({ checks }) => checks)),
      }),
    ],
  };
});
