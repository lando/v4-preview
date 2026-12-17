import { type BrowserStatus, renderAppStatusPage } from "@lando/container-runtime/http-status-page";
import type { InfoObservations } from "@lando/engine/operations/info";
import { canOpenHost } from "@lando/engine/services/host-opener";
import { RedactionService } from "@lando/redaction/service";
import type { RendererIO } from "@lando/renderer/io";
import { writeDiagnosticLine } from "@lando/renderer/output";
import { layerPlainService } from "@lando/renderer/runtime";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { StartAppResult } from "@lando/sdk/schema";
import { Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Clock, DateTime, Effect, Exit } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { statusFromInfo, statusFromStart } from "./commands/web-status";
import { createWebReport } from "./web-report";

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
  const redactor = yield* (yield* RedactionService).forProfile("secrets", { sourceEnv: env });
  return { selected, capturedAt: yield* capturedAt, redactor };
});

/** A success page holds only if the command as a whole succeeds. */
const settleSuccess = (status: BrowserStatus) => (commandSucceeded: boolean) =>
  commandSucceeded ? status : unavailable;

const warn = (message: string) =>
  Renderer.use((renderer) => renderer.message.warn(message)).pipe(Effect.ignoreCause);

const present = Effect.fnUntraced(
  function* (report: WebReport) {
    const { env, io } = yield* CliInvocation;
    const redactor = yield* (yield* RedactionService).forProfile("secrets", { sourceEnv: env });
    yield* writeDiagnosticLine(`Web report: ${escapeDiagnosticText(redactor.redactString(report.path))}`);
    if (io.isTTY && io.stdoutIsTTY && canOpenHost({ platform: process.platform, env })) {
      yield* report.open.pipe(
        Effect.interruptible,
        Effect.timeout("5 seconds"),
        Effect.catchCause(() => warn("Could not open the web report. Open the file above in a browser.")),
      );
    }
  },
  Effect.catchCause(() => warn("Could not display the web report.")),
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
        Effect.catchCause(() => warn("Could not update the web report.")),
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
}).pipe(Effect.catchCause(() => Effect.as(warn("Could not save the web report."), undefined)));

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
  return { operation: run, finish: settlement.finish };
};

export const reportInfo = <E, R>(operation: Effect.Effect<InfoObservations, E, R>, selected: boolean) => {
  const settlement = makeSettlement();
  const publish = Effect.fnUntraced(function* (status: BrowserStatus, settle?: PendingReport["settle"]) {
    const report = yield* createWebReport(renderAppStatusPage(status));
    if (settle !== undefined) settlement.hold({ report, io: (yield* CliInvocation).io, settle });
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
    }).pipe(Effect.catchCause(() => warn("Could not save the web report."))),
  ).pipe(Effect.map(({ result }) => result));
  return { operation: run, finish: settlement.finish };
};
