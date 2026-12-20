import type { PrivateGroupHost } from "@lando/paths/private-group";
import { type HostChangeProposal, PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Result } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import {
  deferRootPrivacyDoctorFix,
  planDoctorRootPrivacyTarget,
  rootPrivacySolutionDescription,
} from "../host-changes/root-privacy-doctor";
import { landoInvocationPrefix } from "../lando-invocation-prefix";
import { type WebReportRefusal, evaluateWebReportStorage, webReportRemedy } from "../web-report-storage";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";
import type { DoctorSectionRun } from "./doctor-host-fix";

export const WEB_REPORT_STORAGE_CHECK = "web-report-storage";

export interface WebReportStorageDoctorOptions {
  readonly platform?: NodeJS.Platform;
  readonly euid?: number;
  readonly host?: PrivateGroupHost;
  readonly verify?: (path: string) => Promise<void>;
  readonly fix?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly invocation?: ReadonlyArray<string>;
  readonly uid?: number;
}

const verifyReportDirectory = Effect.fnUntraced(function* (
  path: string,
  injected?: (path: string) => Promise<void>,
) {
  if (injected !== undefined)
    return yield* Effect.tryPromise({ try: () => injected(path), catch: (cause) => cause });
  const provided = yield* Effect.serviceOption(PrivateFileAccessService);
  if (provided._tag === "Some")
    return yield* Effect.tryPromise({
      try: () => provided.value.verify(path, "directory"),
      catch: (cause) => cause,
    });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(PrivateFileAccessService.layer);
      const access = Context.get(context, PrivateFileAccessService);
      return yield* Effect.tryPromise({
        try: () => access.verify(path, "directory"),
        catch: (cause) => cause,
      });
    }),
  );
});

/** Predicts the web-report writer's storage refusals without creating or locking anything. */
export const webReportStorageDoctor = Effect.fn("Doctor.webReportStorage")(function* (
  redact: (value: string) => string,
  options: WebReportStorageDoctorOptions = {},
): Effect.fn.Return<DoctorSectionRun, never, PathsService> {
  const paths = yield* PathsService;
  const { userCacheRoot } = paths.roots;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? (yield* CliInvocation).env;
  const invocation = options.invocation ?? landoInvocationPrefix(process.execPath, process.argv);
  const uid = options.uid ?? options.euid ?? process.getuid?.();

  const evaluate = Effect.fnUntraced(function* (): Effect.fn.Return<
    { readonly checks: ReadonlyArray<DoctorFinding>; readonly proposal?: HostChangeProposal },
    never
  > {
    const warnFinding = Effect.fnUntraced(function* (refusal: WebReportRefusal) {
      const path = redact(refusal.path);
      const redactedRefusal = { ...refusal, path };
      const plan =
        platform === "win32"
          ? undefined
          : yield* planDoctorRootPrivacyTarget({
              paths,
              targetPath: refusal.path,
              uid,
              env,
              invocation,
              ...(options.host === undefined ? {} : { host: options.host }),
            });
      const proposal = plan?.proposal;
      const finding = warnCheck({
        name: WEB_REPORT_STORAGE_CHECK,
        subject: path,
        recovery: proposal === undefined ? "manual" : "automatic",
        context: {
          reason: refusal.reason,
          path,
          ...(refusal.mode === undefined ? {} : { mode: refusal.mode }),
        },
        solutions: [
          {
            kind: "manual",
            description: rootPrivacySolutionDescription(
              webReportRemedy(redactedRefusal),
              proposal !== undefined,
            ),
          },
        ],
      });
      return {
        checks: [finding],
        ...(proposal === undefined ? {} : { proposal }),
      };
    });

    const outcome = yield* Effect.promise(() =>
      evaluateWebReportStorage(userCacheRoot, {
        platform,
        ...(options.euid === undefined ? {} : { euid: options.euid }),
        ...(options.host === undefined ? {} : { host: options.host }),
      }),
    );
    if (!outcome.ok) return yield* warnFinding(outcome.refusal);
    if (platform === "win32" && outcome.reportExists) {
      const verified = yield* verifyReportDirectory(outcome.path, options.verify).pipe(Effect.result);
      if (Result.isFailure(verified))
        return yield* warnFinding({
          reason: "acl-unverified",
          path: outcome.path,
          ...(outcome.mode === undefined ? {} : { mode: outcome.mode }),
        });
    }
    return {
      checks: [
        passCheckNamed({
          name: WEB_REPORT_STORAGE_CHECK,
          context: { path: redact(outcome.path) },
        }),
      ],
    };
  });

  const first = yield* evaluate();
  if (options.fix !== true || first.proposal === undefined) return { checks: first.checks };
  return {
    checks: first.checks,
    fixes: [
      yield* deferRootPrivacyDoctorFix({
        check: WEB_REPORT_STORAGE_CHECK,
        proposal: first.proposal,
        redact,
        recheck: evaluate().pipe(Effect.map(({ checks }) => checks)),
      }),
    ],
  };
});
