import { afterEach, describe, expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { RendererHost } from "@lando/renderer/io";
import { loadInteractivePromptDriver } from "@lando/renderer-lando";
import { InteractionService } from "@lando/sdk/services";
import { Cause, Effect, Exit } from "effect";
import { requireConfirmation } from "../../src/cli/require-confirmation";
import { resetInteractivePromptDegradationForTest } from "../../src/interaction/interactive-driver.ts";
import {
  makeDefaultResolveInteractionDriver,
  makeInteractionService,
} from "../../src/interaction/service.ts";

const fixture = (signal?: AbortSignal) => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const writes: string[] = [];
  const notices: string[] = [];
  const waiting = Promise.withResolvers<void>();
  const stderr = Object.assign(
    new Writable({
      write(chunk, _encoding, callback) {
        writes.push(String(chunk));
        if (String(chunk).includes("CONFIRM_TOKEN")) waiting.resolve();
        callback();
      },
    }),
    { isTTY: true },
  );
  const service = makeInteractionService({
    stdin,
    stderr,
    resolveDriver: makeDefaultResolveInteractionDriver({
      env: {},
      importRendererPlugin: async () => ({ loadInteractivePromptDriver }),
      debug: async (message) => {
        notices.push(message);
      },
    }),
  });
  return {
    stdin,
    stderr,
    writes,
    notices,
    waiting,
    service,
    signal,
  };
};

afterEach(resetInteractivePromptDegradationForTest);

test("a fire-and-forget stderr sink cannot present a command confirmation", async () => {
  const h = fixture();
  h.stdin.end("yes\n");
  try {
    const result = await Effect.runPromise(
      requireConfirmation({
        commandId: "app:storage:reset",
        yes: false,
        message: "Delete this volume?",
      }).pipe(
        Effect.provideService(
          InteractionService,
          makeInteractionService({ stdin: h.stdin, stderr: h.stderr }),
        ),
        Effect.provideService(RendererHost, {
          env: {},
          io: { writeStdout: () => {}, writeStderr: () => {} },
        }),
        Effect.result,
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CommandConfirmationError", reason: "non-interactive" },
    });
    expect(h.stdin.readableLength).toBe(4);
  } finally {
    h.stdin.destroy();
    h.stderr.destroy();
  }
});

test.each([false, true])(
  "reads a buffered approval only after the full disclosure succeeds (failure=%s)",
  async (fails) => {
    const message = ["Reset?", ...Array.from({ length: 5000 }, (_, i) => `Approved volume ${i}`)].join("\n");
    const pending = Promise.withResolvers<(error?: Error) => void>();
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const writes: string[] = [];
    const stderr = Object.assign(
      new Writable({
        write(chunk, _encoding, done) {
          writes.push(String(chunk));
          pending.resolve(done);
        },
      }),
      { isTTY: true },
    );
    stdin.end("yes\n");
    try {
      const answer = Effect.runPromise(
        requireConfirmation({ commandId: "app:storage:reset", yes: false, message }).pipe(
          Effect.provideService(InteractionService, makeInteractionService({ stdin, stderr })),
          Effect.result,
        ),
      );
      const deliver = await pending.promise;
      expect(writes.join("")).toContain(message);
      expect(stdin.readableLength).toBe(4);
      deliver(fails ? new Error("stderr delivery failed") : undefined);
      expect(await answer).toMatchObject(
        fails
          ? { _tag: "Failure", failure: { _tag: "CommandConfirmationError", reason: "non-interactive" } }
          : { _tag: "Success" },
      );
    } finally {
      stdin.destroy();
      stderr.destroy();
    }
  },
);

describe("rich-driver confirmations use the shared inline reader", () => {
  test.each([
    { answer: "y", default: false, expected: true },
    { answer: "", default: false, expected: false },
    { answer: "n", default: true, expected: false },
    { answer: "", default: true, expected: true },
    { answer: "\nn", expected: false },
  ])("preserves buffered questionnaire input for %j", async (spec) => {
    // Given one chunk containing a questionnaire answer and the later decision.
    const h = fixture();
    h.stdin.end(`questionnaire-value\n${spec.answer}\n`);
    try {
      await Effect.runPromise(
        Effect.scoped(
          h.service.promptAll([{ name: "token", type: "secret", message: "QUESTIONNAIRE_TOKEN" }], {
            mode: "interactive",
          }),
        ),
      );
      h.stderr.write("\nPREPARED_CONTEXT\n");
      const before = h.writes.join("");

      // When the same service asks a rich-driver confirmation.
      const answer = await Effect.runPromise(
        Effect.scoped(
          h.service.confirm({
            name: "decision",
            message: "CONFIRM_TOKEN",
            mode: "interactive",
            ...(spec.default === undefined ? {} : { default: spec.default }),
          }),
        ),
      );

      // Then the buffered decision wins without a new reader, repaint, or degradation notice.
      expect(answer).toBe(spec.expected);
      expect(h.writes.join("").startsWith(before)).toBe(true);
      expect(h.writes.join("")).not.toContain("\x1b[");
      expect(h.notices).toEqual([]);
      expect(h.stdin.listenerCount("data")).toBe(0);
    } finally {
      h.stdin.destroy();
      h.stderr.destroy();
    }
  });

  test("invocation abort cancels a pending inline decision and detaches its reader", async () => {
    // Given the actual rich driver and a confirmation waiting on line input.
    const controller = new AbortController();
    const h = fixture(controller.signal);
    const answer = Effect.runPromiseExit(
      Effect.scoped(
        h.service.confirm({
          name: "decision",
          message: "CONFIRM_TOKEN",
          default: false,
          mode: "interactive",
        }),
      ),
      { signal: controller.signal },
    );
    try {
      await h.waiting.promise;

      // When the invocation is cancelled.
      controller.abort();

      // Then cancellation interrupts cleanly and the shared stdin listener is released.
      const exit = await answer;
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(h.stdin.listenerCount("data")).toBe(0);
      expect(h.notices).toEqual([]);
    } finally {
      h.stdin.destroy();
      h.stderr.destroy();
    }
  });

  test("questionnaire batches with boolean confirm options use the rich driver while standalone confirm stays inline", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const writes: string[] = [];
    const stderr = Object.assign(
      new Writable({
        write(chunk, _encoding, callback) {
          writes.push(String(chunk));
          callback();
        },
      }),
      { isTTY: true },
    );
    const driverAsked: string[] = [];
    const realDriver = await loadInteractivePromptDriver({ noColor: true });
    const service = makeInteractionService({
      stdin,
      stderr,
      resolveDriver: async () => ({
        ...(realDriver.declines === undefined ? {} : { declines: realDriver.declines }),
        ...(realDriver.supportsOmission === true ? { supportsOmission: true } : {}),
        readRaw: async (request) => {
          driverAsked.push(request.prompt.name);
          if (request.prompt.type === "confirm") return "y";
          if (request.prompt.type === "select") return "1";
          return "my-drupal-cms";
        },
      }),
    });
    stdin.end("n\n");
    try {
      // Questionnaire batch (matching Drupal CMS's text + select + confirm mix) uses the rich driver
      const answers = await Effect.runPromise(
        Effect.scoped(
          service.promptAll(
            [
              { name: "name", type: "text", message: "App name" },
              { name: "webserver", type: "select", message: "Web server", choices: ["apache", "nginx"] },
              {
                name: "testing",
                type: "confirm",
                message: "Add PHPUnit and browser testing?",
                default: false,
              },
              { name: "cron", type: "confirm", message: "Run Drupal cron every hour?", default: false },
            ],
            { mode: "interactive" },
          ),
        ),
      );
      expect(answers).toEqual({ name: "my-drupal-cms", webserver: "apache", testing: true, cron: true });
      expect(driverAsked).toEqual(["name", "webserver", "testing", "cron"]);
      expect(writes).toEqual([]);

      // Standalone decision confirmation immediately afterward stays inline on stderr
      stderr.write("REVIEW_SUMMARY\n");
      const proceed = await Effect.runPromise(
        Effect.scoped(
          service.confirm({
            name: "decision",
            message: "Create only the Landofile?",
            default: false,
            mode: "interactive",
          }),
        ),
      );
      expect(proceed).toBe(false);
      expect(driverAsked).toEqual(["name", "webserver", "testing", "cron"]);
      expect(writes.join("")).toContain("REVIEW_SUMMARY\nCreate only the Landofile?");
    } finally {
      stdin.destroy();
      stderr.destroy();
    }
  });
});
