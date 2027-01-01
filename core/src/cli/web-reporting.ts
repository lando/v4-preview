import { type BrowserStatus, renderAppStatusPage } from "@lando/container-runtime/http-status-page";
import {
  ROOT_PRIVACY_REPAIR_ADVICE,
  rootPrivacyDefaultRoots,
  rootPrivacyRefusalIsEligible,
} from "@lando/engine/host/root-privacy-repair";
import type { InfoObservations } from "@lando/engine/operations/info";
import { canOpenHost, requireUnmanagedHostOpen } from "@lando/engine/services/host-opener";
import { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import { writeDiagnosticLine } from "@lando/renderer/output";
import { layerPlainService } from "@lando/renderer/runtime";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { StartAppResult } from "@lando/sdk/schema";
import { PathsService, Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Clock, DateTime, Effect, Exit, Option } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { resolveSecretsRedactor } from "./commands/secrets-redactor";
import { statusFromInfo, statusFromStart } from "./commands/web-status";
import { WebReportError, createWebReport } from "./web-report";
import { type WebReportRefusal, webReportRefusalText } from "./web-report-storage";

type WebReport = Effect.Success<ReturnType<typeof createWebReport>>;

/** A published report and the page it settles to once the command's exit status is known. */
interface PendingReport {
  readonly report: WebReport;
  readonly io: RendererIO;
  readonly settle: (commandSucceeded: boolean) => BrowserStatus;
}

const unavailable = { kind: "unavailable" } as const satisfies BrowserStatus;

const capturedAt = DateTime.now.pipe(
  Effect.map(DateTime.formatLocal({ dateStyle: "medium", timeStyle: "long" })),
);

const snapshotOptions = Effect.fnUntraced(function* (selected: boolean) {
  const { env } = yield* CliInvocation;
  // Read after the operation so every secret it registered is masked.
  const redactor = yield* (yield* RedactionService).forProfile("secrets", { hostEnv: env });
  return { selected, capturedAt: yield* capturedAt, redactor };
});

/** A success page holds only if the command as a whole succeeds. */
const settleSuccess = (status: BrowserStatus) => (commandSucceeded: boolean) =>
  commandSucceeded ? status : unavailable;

const warn = (message: string) =>
  Renderer.use((renderer) => renderer.message.warn(message)).pipe(Effect.ignoreCause);

export interface WebReportAdviceContext {
  readonly cacheRoot: string;
  readonly defaultCacheRoot: string | undefined;
  readonly platform: string;
}

/** The repair advice appended when a refusal names an eligible cache root or web-reports path. */
export const webReportPrivacyAdvice = (
  refusal: WebReportRefusal,
  context: WebReportAdviceContext,
): string => {
  const shared = {
    platform: context.platform,
    configuredRoot: context.cacheRoot,
    defaultRoot: context.defaultCacheRoot,
    path: refusal.path,
    reason: refusal.reason,
  };
  const eligible =
    rootPrivacyRefusalIsEligible({ policy: "go-w", ...shared }) ||
    rootPrivacyRefusalIsEligible({ policy: "0700", ...shared });
  return eligible ? ` ${ROOT_PRIVACY_REPAIR_ADVICE}` : "";
};

const redactedFailure = (
  cause: Cause.Cause<unknown>,
  env: Readonly<Record<string, string | undefined>>,
  adviceContext?: WebReportAdviceContext,
) =>
  Effect.gen(function* () {
    const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
    if (!(failure instanceof WebReportError)) return undefined;
    const { redact } = yield* resolveSecretsRedactor({ hostEnv: env });
    if (failure.refusal !== undefined) {
      const advice =
        adviceContext === undefined ? "" : webReportPrivacyAdvice(failure.refusal, adviceContext);
      // Redact the path before quoting it into the remedy, so a redacted token cannot leave broken quotes.
      const path = redact(failure.refusal.path);
      const fields = webReportRefusalText({ ...failure.refusal, path });
      return `${fields.message} ${fields.remediation}${advice}`.trim();
    }
    return redact(`${failure.message} ${failure.remediation}`.trim());
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));

/** Shows a typed report refusal's message and remedy, redacted; only untyped defects use the fallback. */
const warnFailure = (
  fallback: string,
  cause: Cause.Cause<unknown>,
  env: Readonly<Record<string, string | undefined>>,
  adviceContext?: WebReportAdviceContext,
) => redactedFailure(cause, env, adviceContext).pipe(Effect.flatMap((message) => warn(message ?? fallback)));

/**
 * Late settlement runs after runtime teardown, when the invocation's registered redaction values are
 * gone. Omit the path and its remedy rather than quote text a fallback redactor cannot guarantee safe.
 */
const lateFailureMessage = (fallback: string, cause: Cause.Cause<unknown>): string => {
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (!(failure instanceof WebReportError) || failure.refusal === undefined) return fallback;
  const base = fallback.replace(/\.$/u, "");
  return `${base} (${failure.refusal.reason}). Run \`lando doctor --section lando-roots\` to check the web report storage.`;
};

const warnOperationFailure = (fallback: string) =>
  Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
    const { env } = yield* CliInvocation;
    const paths = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
    const adviceContext: WebReportAdviceContext | undefined =
      paths === undefined
        ? undefined
        : {
            cacheRoot: paths.roots.userCacheRoot,
            defaultCacheRoot: rootPrivacyDefaultRoots({
              env,
              platform: paths.platform,
            }).userCacheRoot,
            platform: paths.platform,
          };
    yield* warnFailure(fallback, cause, env, adviceContext);
  });

const willOpen = Effect.gen(function* () {
  const { env, io } = yield* CliInvocation;
  return io.isTTY && io.stdoutIsTTY && canOpenHost({ platform: process.platform, env });
});

// Refuse known desktop work before staging a report or running the command.
// Presentation warnings are reserved for ordinary report failures.
const preflight = Effect.flatMap(willOpen, (open) => (open ? requireUnmanagedHostOpen : Effect.void));

const present = Effect.fnUntraced(
  function* (report: WebReport) {
    const { env } = yield* CliInvocation;
    const redactor = yield* (yield* RedactionService).forProfile("secrets", { hostEnv: env });
    yield* writeDiagnosticLine(`Web report: ${escapeDiagnosticText(redactor.redactString(report.path))}`);
    if (yield* willOpen) {
      yield* report.open.pipe(
        Effect.interruptible,
        Effect.timeout("5 seconds"),
        Effect.catchCause(
          warnOperationFailure("Could not open the web report. Open the file above in a browser."),
        ),
      );
    }
  },
  Effect.catchCause(warnOperationFailure("Could not display the web report.")),
);

/**
 * One invocation's report. `finish` runs after the command boundary has settled
 * and torn down its runtime, so a late failure can still withdraw a success page.
 */
const makeSettlement = () => {
  let pending: PendingReport | undefined;
  const finish = (exitCode: number | undefined): Promise<void> => {
    const current = pending;
    pending = undefined;
    if (current === undefined) return Promise.resolve();
    return Effect.runPromise(
      Effect.suspend(() => current.report.replace(renderAppStatusPage(current.settle(exitCode === 0)))).pipe(
        Effect.provide(PrivateFileAccessService.layer),
        Effect.catchCause((cause) => warn(lateFailureMessage("Could not update the web report.", cause))),
        Effect.provide(layerPlainService(current.io)),
      ),
    );
  };
  return {
    hold: (next: PendingReport) => {
      pending = next;
    },
    finish,
  };
};

const startingReport = Effect.gen(function* () {
  const deadlineMs = (yield* Clock.currentTimeMillis) + 10 * 60_000;
  return yield* createWebReport(renderAppStatusPage({ kind: "starting", deadlineMs }));
}).pipe(
  Effect.catchCause((cause) =>
    warnOperationFailure("Could not save the web report.")(cause).pipe(Effect.as(undefined)),
  ),
);

export const reportStart = <E, R>(operation: Effect.Effect<StartAppResult, E, R>, selected: boolean) => {
  const settlement = makeSettlement();
  const settleFrom = Effect.fnUntraced(function* (exit: Exit.Exit<StartAppResult, E>) {
    if (Exit.isSuccess(exit))
      return settleSuccess(statusFromStart(exit.value, yield* snapshotOptions(selected)));
    const status: BrowserStatus = Cause.hasInterruptsOnly(exit.cause)
      ? { kind: "interrupted" }
      : { kind: "failed" };
    return () => status;
  });
  // Protect publication through finalizer installation, never the opener or the start itself.
  const run = Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const report = yield* startingReport;
      if (report === undefined) return yield* restore(operation);
      const { io } = yield* CliInvocation;
      settlement.hold({ report, io, settle: () => unavailable });
      return yield* restore(Effect.andThen(present(report), operation)).pipe(
        Effect.onExit((exit) =>
          settleFrom(exit).pipe(
            Effect.map((settle) => settlement.hold({ report, io, settle })),
            Effect.ignoreCause,
          ),
        ),
      );
    }),
  );
  return { operation: Effect.andThen(preflight, run), finish: settlement.finish };
};

export const reportInfo = <E, R>(operation: Effect.Effect<InfoObservations, E, R>, selected: boolean) => {
  const settlement = makeSettlement();
  const publish = Effect.fnUntraced(function* (status: BrowserStatus, settle?: PendingReport["settle"]) {
    const report = yield* createWebReport(renderAppStatusPage(status));
    if (settle !== undefined) {
      const { io } = yield* CliInvocation;
      settlement.hold({ report, io, settle });
    }
    yield* present(report);
  });
  const run = Effect.onExit(operation, (exit) =>
    Effect.gen(function* () {
      if (Exit.isSuccess(exit)) {
        const status = statusFromInfo(exit.value, yield* snapshotOptions(selected));
        return yield* publish(status, settleSuccess(status));
      }
      // A cancelled snapshot leaves no report and opens no browser.
      if (!Cause.hasInterruptsOnly(exit.cause)) yield* publish(unavailable);
    }).pipe(Effect.catchCause(warnOperationFailure("Could not save the web report."))),
  ).pipe(Effect.map(({ result }) => result));
  return { operation: Effect.andThen(preflight, run), finish: settlement.finish };
};
