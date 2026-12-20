import type { PrivateGroupHost } from "@lando/paths/private-group";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Result } from "effect";
import { type WebReportRefusal, evaluateWebReportStorage, webReportRemedy } from "../web-report-storage";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

export const WEB_REPORT_STORAGE_CHECK = "web-report-storage";

export interface WebReportStorageDoctorOptions {
  readonly platform?: NodeJS.Platform;
  readonly euid?: number;
  readonly host?: PrivateGroupHost;
  readonly verify?: (path: string) => Promise<void>;
}

const warnFinding = (redact: (value: string) => string, refusal: WebReportRefusal): DoctorFinding => {
  const path = redact(refusal.path);
  const redactedRefusal = { ...refusal, path };
  return warnCheck({
    name: WEB_REPORT_STORAGE_CHECK,
    subject: path,
    recovery: "manual",
    context: {
      reason: refusal.reason,
      path,
      ...(refusal.mode === undefined ? {} : { mode: refusal.mode }),
    },
    solutions: [
      {
        kind: "manual",
        description: webReportRemedy(redactedRefusal),
      },
    ],
  });
};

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
): Effect.fn.Return<readonly DoctorFinding[], never, PathsService> {
  const { userCacheRoot } = (yield* PathsService).roots;
  const platform = options.platform ?? process.platform;
  const outcome = yield* Effect.promise(() =>
    evaluateWebReportStorage(userCacheRoot, {
      platform,
      ...(options.euid === undefined ? {} : { euid: options.euid }),
      ...(options.host === undefined ? {} : { host: options.host }),
    }),
  );
  if (!outcome.ok) return [warnFinding(redact, outcome.refusal)];
  if (platform === "win32" && outcome.reportExists) {
    const verified = yield* verifyReportDirectory(outcome.path, options.verify).pipe(Effect.result);
    if (Result.isFailure(verified)) {
      return [
        warnFinding(redact, {
          reason: "acl-unverified",
          path: outcome.path,
          ...(outcome.mode === undefined ? {} : { mode: outcome.mode }),
        }),
      ];
    }
  }
  return [
    passCheckNamed({
      name: WEB_REPORT_STORAGE_CHECK,
      context: { path: redact(outcome.path) },
    }),
  ];
});
