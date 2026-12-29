import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { runAppEvent } from "../../src/operations/events.ts";
import { ProjectApprovals } from "../../src/project-approval/authorize.ts";
import { compiledEventFixture } from "./compiled-event-fixture.ts";

test.each([
  ["{{{{ env.CANARY }}", "{{ env.CANARY }}"],
  ["{{{{ event.CANARY }}", "{{ event.CANARY }}"],
  ["$${secret:CANARY}", "${secret:CANARY}"],
  ["{{ load('./payload.txt') }}", "{{ env.CANARY }} ${secret:CANARY}"],
] as const)(
  "keeps compiled task bytes identical in direct and event execution: %s",
  async (authored, literal) => {
    // Given a real compiled task and an event referencing it.
    const h = await compiledEventFixture(
      `tooling:\n  check:\n    cmd: ${JSON.stringify(authored)}\nevents:\n  pre-start:\n    - task: check`,
    );
    try {
      // When both entrypoints execute through the fake provider.
      await h.direct();
      await h.event();
      await h.event({ ...h.plan, extensions: JSON.parse(JSON.stringify(h.plan.extensions)) });
      // Then neither entrypoint interprets the semantic task again.
      expect(h.specs.map((spec) => spec.command[2])).toEqual(Array(3).fill(literal));
      expect(h.reads).toEqual([]);
    } finally {
      await h.close();
    }
  },
);

test("keeps project cmd, defer, task vars and canonical inputs inert", async () => {
  // Given escaped and loaded strings at each compiled event leaf boundary.
  const h = await compiledEventFixture(`tooling:
  check:
    cmd: echo check
events:
  pre-start:
    - cmd: "{{{{ env.CANARY }}"
      env:
        TOKEN: "$\u0024{secret:CANARY}"
    - task: check
      vars:
        value: "{{{{ env.CANARY }}"
    - lando: info
      flags:
        literal: "{{{{ broken"
        tags: ["{{ load('./payload.txt') }}"]
      args:
        value: "{{{{ env.CANARY }}"
      raw: ["$\u0024{secret:CANARY}"]
    - defer: "{{ load('./payload.txt') }}"`);
  try {
    // When the compiled event runs.
    await h.event();
    // Then all executable bytes and canonical input data retain their literal meaning.
    expect(h.specs.map((spec) => spec.command[2])).toEqual([
      "{{ env.CANARY }}",
      "echo check",
      "{{ env.CANARY }} ${secret:CANARY}",
    ]);
    expect(h.specs[0]?.env?.TOKEN).toBe("${secret:CANARY}");
    expect(h.canonical[0]).toMatchObject({
      flags: { literal: "{{ broken", tags: ["{{ env.CANARY }} ${secret:CANARY}"] },
      args: { value: "{{ env.CANARY }}" },
      argv: ["${secret:CANARY}"],
    });
    expect(h.reads).toEqual([]);
  } finally {
    await h.close();
  }
});

test("retains authored host expressions while project expressions use captured context", async () => {
  // Given an authored GLOBAL host event and an already-compiled project expression.
  const h = await compiledEventFixture('events:\n  pre-start:\n    - cmd: "{{ env.CANARY }}"', {
    hostEvents: { "pre-start": [{ lando: "{{ event.CANARY }}" }] },
  });
  try {
    // When the event receives runtime context.
    const checked: string[] = [];
    const approvals = Layer.succeed(ProjectApprovals, ({ grants }, mode) =>
      Effect.sync(() => void checked.push(...grants.map(({ scope }) => `${mode} ${scope}`))),
    );
    await Effect.runPromise(
      runAppEvent(h.plan, "pre-start", { CANARY: "runtime-canary" }).pipe(
        Effect.provide(Layer.merge(h.runtime, approvals)),
      ),
    );
    expect(checked).toEqual(["check environment:CANARY"]);
    // Then only the authored host expression consumes it.
    expect(h.canonical[0]?.command).toBe("runtime-canary");
    expect(h.specs[0]?.command[2]).toBe("captured-canary");
    expect(h.reads).toEqual([]);
  } finally {
    await h.close();
  }
});

test("reports a runtime condition that is not a boolean as a step that did not run", async () => {
  // Given a condition that evaluates to the event's string payload.
  const h = await compiledEventFixture(
    'events:\n  pre-start:\n    - cmd: echo forbidden\n      if: "{{ event.CANARY }}"',
  );
  try {
    // When the event executes.
    const error = await Effect.runPromise(
      runAppEvent(h.plan, "pre-start", { CANARY: "runtime-canary" }).pipe(
        Effect.provide(h.runtime),
        Effect.flip,
      ),
    );
    // Then the refusal is the message, not process output, and no exit code is invented.
    expect(error).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      index: 0,
      message: expect.stringContaining("Event pre-start step 1 did not run:"),
      outputTail: "",
    });
    expect(error).not.toHaveProperty("exitCode");
    expect(error.remediation).not.toContain("Bun Shell");
    expect(h.specs).toEqual([]);
  } finally {
    await h.close();
  }
});

test("rejects an inert compiled condition instead of evaluating it against runtime context", async () => {
  // Given a literal condition string that would become true if reparsed.
  const h = await compiledEventFixture(
    "events:\n  pre-start:\n    - cmd: echo forbidden\n      if: \"{{{{ event.CANARY == 'runtime-canary' }}\"",
  );
  try {
    // When the event executes with the matching runtime context.
    const error = await Effect.runPromise(
      runAppEvent(h.plan, "pre-start", { CANARY: "runtime-canary" }).pipe(
        Effect.provide(h.runtime),
        Effect.flip,
      ),
    );
    expect(error).toMatchObject({
      _tag: "LandofileEventStepFailedError",
      index: 0,
      message: "Event pre-start step 1 did not run: Compiled event step condition must be a boolean.",
      outputTail: "",
    });
    expect(error).not.toHaveProperty("exitCode");
    // Then no command or secret lookup occurs.
    expect(h.specs).toEqual([]);
    expect(h.reads).toEqual([]);
  } finally {
    await h.close();
  }
});
