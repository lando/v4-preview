import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { PreStartEvent } from "@lando/sdk/events";
import { override, reset } from "@lando/sdk/landofile";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { DateTime, Effect, Logger } from "effect";
import { type EngineCompositionInputs, installEngineComposition } from "../../src/composition.ts";
import { publishAndRunAppEvent } from "../../src/operations/events.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import {
  collectSensitiveEventCommandTokens,
  sensitiveEventCommandTokensForDocuments,
  sensitiveEventCommandTokensForPlan,
} from "../../src/services/event-command-redaction.ts";

const CANARY = "zanzibar-quokka";

let installed: EngineCompositionInputs | undefined;
beforeEach(() => {
  installed = globalThis.__landoEngineCompositionInputs;
  installEngineComposition({
    ...(installed as EngineCompositionInputs),
    recordedCommandInputs: async ({ ids }) =>
      new Map(
        ids.flatMap((id) =>
          id === "notify:send" || id === "app:deploy"
            ? [
                [
                  id,
                  {
                    id,
                    flags: {
                      pin: { type: "string", sensitive: true },
                      note: { type: "string" },
                      bundle: { type: "string", sensitive: true },
                    },
                    args: { destination: { type: "string", sensitive: true } },
                  },
                ] as const,
              ]
            : [],
        ),
      ),
  });
});
afterEach(() => {
  if (installed !== undefined) installEngineComposition(installed);
});

test("collects sensitive flag and arg values, including nested ones, and nothing else", async () => {
  const tokens = await Effect.runPromise(
    collectSensitiveEventCommandTokens({
      steps: [
        {
          lando: "notify:send",
          flags: {
            pin: CANARY,
            note: "visible-note",
            bundle: ["nested-one", { inner: "nested-two" }],
          },
          args: { destination: "arg-canary" },
        },
        { lando: "unknown:cmd", flags: { pin: "unknown-command-value" } },
        { cmd: "echo hi" },
        "echo hi",
      ],
    }),
  );
  expect([...tokens].sort()).toEqual(["arg-canary", "nested-one", "nested-two", CANARY].sort());
});

test("skips templated values and templated command ids", async () => {
  const tokens = await Effect.runPromise(
    collectSensitiveEventCommandTokens({
      steps: [
        { lando: "notify:send", flags: { pin: "{{ secrets.pin }}" } },
        { lando: "notify:send", flags: { pin: "${PIN}" } },
        { lando: "{{ event.command }}", flags: { pin: CANARY } },
      ],
    }),
  );
  expect(tokens).toEqual([]);
});

test("collects tooling task values from the task declaration, named and raw", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            flags: {
              pin: { type: "string", sensitive: true },
              note: { type: "string" },
            },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            { lando: "app:deploy", flags: { pin: CANARY, note: "visible-note" } },
            { lando: "app:deploy", raw: ["--pin", "raw-canary", "--note", "visible-note"] },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual([CANARY, "raw-canary"].sort());
});

test("registers sensitive plan values before the pre-start frame is published", async () => {
  const plan = withProjectEvents(
    makeAppPlanFixture({
      id: AppId.make("sensitive-events"),
      name: "sensitive-events",
      slug: "sensitive-events",
      root: AbsolutePath.make("/tmp/sensitive-events"),
      services: {},
      metadata: { resolvedAt: DateTime.makeUnsafe("2026-12-31T00:00:00Z"), source: "test", runtime: 4 },
    }),
    {
      "post-start": [{ lando: "notify:send", flags: { pin: CANARY, note: "visible-note" } }],
    },
  );
  const event = PreStartEvent.make({
    scope: "app",
    triggeredBy: "app:start",
    app: { kind: "user", id: plan.id, root: plan.root },
    plan,
    timestamp: DateTime.makeUnsafe("2026-12-31T00:00:00Z"),
  });
  const redaction = makeRedactionService();
  let frame = "";
  await Effect.runPromise(
    publishAndRunAppEvent(plan, "pre-start", event).pipe(
      Effect.provideService(EventService, {
        publish: (published: unknown) =>
          Effect.promise(async () => {
            const redactor = await Effect.runPromise(redaction.forProfile("secrets", {}));
            frame = redactor.redactString(JSON.stringify(published));
          }),
      } as never),
      Effect.provideService(RedactionService, redaction),
    ),
  );
  expect(frame).not.toContain(CANARY);
  expect(frame).toContain("[redacted]");
  expect(frame).toContain("visible-note");
});

test("app:* steps consult recorded declarations and secret-named flags, not only tooling", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            flags: { note: { type: "string", sensitive: true } },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            {
              lando: "app:deploy",
              flags: { pin: "recorded-canary", note: "tooling-canary", apiToken: "secret-named-canary" },
              raw: ["--api-token", "raw-secret-named", "--pin", "raw-not-declaration-masked"],
            },
            { lando: "app:unknown", flags: { apiToken: "unknown-secret-named", pin: "unknown-plain" } },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual(
    [
      "recorded-canary",
      "tooling-canary",
      "secret-named-canary",
      "raw-secret-named",
      "unknown-secret-named",
    ].sort(),
  );
});

test("a secret-named raw flag followed by another flag does not swallow that flag", async () => {
  const tokens = await Effect.runPromise(
    collectSensitiveEventCommandTokens({
      steps: [
        { lando: "unknown:cmd", raw: ["--api-token", "--client-secret", "second-flag-canary"] },
        { lando: "unknown:cmd", raw: ["--api-token=", "--client-secret=equals-canary"] },
        { lando: "unknown:cmd", raw: ["--api-token", "--verbose", "--client-secret", "after-switch"] },
        {
          lando: "unknown:cmd",
          raw: ["--api-token", "first-value-canary", "--client-secret", "next-canary"],
        },
        { lando: "unknown:cmd", raw: ["--api-token=--client-secret", "--client-secret", "still-parsed"] },
        { lando: "unknown:cmd", raw: ["--api-token", 123456] },
      ],
    }),
  );
  expect([...tokens].sort()).toEqual(
    [
      "--client-secret",
      "123456",
      "after-switch",
      "equals-canary",
      "first-value-canary",
      "next-canary",
      "second-flag-canary",
      "still-parsed",
    ].sort(),
  );
});

test("collects long numeric sensitive values and drops short ones and booleans", async () => {
  const tokens = await Effect.runPromise(
    collectSensitiveEventCommandTokens({
      steps: [
        {
          lando: "notify:send",
          flags: { pin: 123456, bundle: [7654321, true, { inner: 2222 }] },
          args: { destination: 1234 },
        },
      ],
    }),
  );
  expect([...tokens].sort()).toEqual(["123456", "7654321"].sort());
});

test("task steps mask sensitive and secret-named var overrides", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            vars: { note: { sh: "echo note", sensitive: true } },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            {
              task: "deploy",
              vars: { note: CANARY, apiToken: "var-secret-named", other: "visible-var" },
              flags: { yes: true },
            },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual([CANARY, "var-secret-named"].sort());
});

test("collects from variant configs and through override wrappers", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: override({
          deploy: {
            service: ":host",
            flags: { pin: { type: "string", sensitive: true } },
            cmd: "echo deploy",
          },
        }),
        events: {
          "pre-start": override([{ lando: "app:deploy", flags: { pin: override("override-canary") } }]),
        },
        variants: [
          {
            config: {
              tooling: {
                release: {
                  service: ":host",
                  flags: { pin: { type: "string", sensitive: true } },
                  cmd: "echo release",
                },
              },
              events: {
                "post-start": [{ lando: "app:release", flags: { pin: "variant-canary" } }],
              },
              hostEvents: {
                "pre-start": [{ lando: "notify:send", flags: { pin: "variant-host-canary" } }],
              },
            },
          },
        ],
      },
    ]),
  );
  expect([...tokens].sort()).toEqual(["override-canary", "variant-canary", "variant-host-canary"].sort());
});

test("override-wrapped command and task ids still collect, reset ids do not", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            vars: { note: { sh: "echo note", sensitive: true } },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            { lando: override("notify:send"), flags: { pin: "wrapped-lando-canary" } },
            { task: override("deploy"), vars: { note: "wrapped-task-canary" } },
            { lando: reset(), flags: { pin: "reset-lando-value" } },
            { task: reset(), vars: { note: "reset-task-value" } },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual(["wrapped-lando-canary", "wrapped-task-canary"].sort());
});

test("numeric raw values next to a sensitive app-task flag collect as decimal text", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            flags: {
              pin: { type: "string", sensitive: true },
              note: { type: "string" },
            },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            { lando: "app:deploy", raw: ["--pin", 123456] },
            { lando: "app:deploy", raw: ["--pin", 1234] },
            { lando: "app:deploy", raw: ["--pin", true] },
            { lando: "app:deploy", raw: ["--note", 7654321, "--pin", "after-numeric-canary"] },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual(["123456", "after-numeric-canary"].sort());
});

test("non-string raw values keep later sensitive values in their slots", async () => {
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments([
      {
        tooling: {
          deploy: {
            service: ":host",
            flags: {
              pin: { type: "string", sensitive: true },
              note: { type: "string" },
            },
            args: {
              first: { type: "string" },
              destination: { type: "string", sensitive: true },
            },
            cmd: "echo deploy",
          },
        },
        events: {
          "pre-start": [
            { lando: "app:deploy", raw: ["--note", true, "--pin", "after-boolean-canary"] },
            { lando: "app:deploy", raw: ["--note", null, "--pin", "after-null-canary"] },
            { lando: "app:deploy", raw: [true, "positional-canary"] },
            { lando: "app:deploy", raw: ["--pin", true] },
            { lando: "app:deploy", raw: ["--pin", null] },
            { lando: "unknown:cmd", raw: [true, "--api-token", "secret-after-boolean"] },
            { lando: "unknown:cmd", raw: ["--verbose", null, "--client-secret", "secret-after-null"] },
            { lando: "unknown:cmd", raw: ["--api-token", true, "--client-secret", "secret-after-value"] },
          ],
        },
      },
    ]),
  );
  expect([...tokens].sort()).toEqual(
    [
      "after-boolean-canary",
      "after-null-canary",
      "positional-canary",
      "secret-after-boolean",
      "secret-after-null",
      "secret-after-value",
    ].sort(),
  );
});

test("script-backed tasks declare sensitive inputs through front matter", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "lando-event-redaction-"));
  await mkdir(join(appRoot, ".lando", "scripts"), { recursive: true });
  await writeFile(
    join(appRoot, ".lando", "scripts", "release.bun.sh"),
    [
      "# ---",
      "# desc: Deploy",
      "# flags:",
      "#   pin:",
      "#     sensitive: true",
      "# ---",
      "echo deploy",
      "",
    ].join("\n"),
  );
  const tokens = await Effect.runPromise(
    sensitiveEventCommandTokensForDocuments(
      [{ events: { "pre-start": [{ lando: "app:release", flags: { pin: CANARY } }] } }],
      { appRoot },
    ),
  );
  expect(tokens).toEqual([CANARY]);
});

test("repeated registration for one plan reads recorded declarations once", async () => {
  let reads = 0;
  installEngineComposition({
    ...(installed as EngineCompositionInputs),
    recordedCommandInputs: async ({ ids }) => {
      reads++;
      return new Map(
        ids.map((id) => [id, { id, flags: { pin: { type: "string", sensitive: true } }, args: {} }] as const),
      );
    },
  });
  const plan = withProjectEvents(
    makeAppPlanFixture({
      id: AppId.make("memo-events"),
      name: "memo-events",
      slug: "memo-events",
      root: AbsolutePath.make("/tmp/memo-events"),
      services: {},
      metadata: { resolvedAt: DateTime.makeUnsafe("2026-12-31T00:00:00Z"), source: "test", runtime: 4 },
    }),
    { "post-start": [{ lando: "notify:send", flags: { pin: CANARY } }] },
  );
  const first = await Effect.runPromise(sensitiveEventCommandTokensForPlan(plan));
  const second = await Effect.runPromise(sensitiveEventCommandTokensForPlan(plan));
  expect(first).toEqual([CANARY]);
  expect(second).toEqual([CANARY]);
  expect(reads).toBe(1);
});

test("a recorded-declaration failure warns and still returns secret-named tokens", async () => {
  installEngineComposition({
    ...(installed as EngineCompositionInputs),
    recordedCommandInputs: async () => {
      throw new Error("recorded inputs unavailable");
    },
  });
  const warnings: string[] = [];
  const logger = Logger.make(({ message }) => warnings.push(String(message)));
  const tokens = await Effect.runPromise(
    collectSensitiveEventCommandTokens({
      steps: [{ lando: "notify:send", flags: { pin: CANARY, apiToken: "secret-named-canary" } }],
    }).pipe(Effect.provide(Logger.layer([logger]))),
  );
  expect(tokens).toEqual(["secret-named-canary"]);
  expect(warnings.some((warning) => warning.includes("recorded command declarations"))).toBe(true);
});
