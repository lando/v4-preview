import { describe, expect, test } from "bun:test";
import * as LandoEventService from "@lando/engine/services/event-service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { renderPlain } from "@lando/renderer/runtime";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { makeAppPlanFixture, makeTestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer } from "effect";

import { makeLandoEventConsumer } from "../src/renderer-runtime.ts";
import { SPINNER_FRAMES, styleFrame } from "../src/task-tree-render.ts";
import {
  SUMMARY_FIXTURES,
  TREE_FIXTURES,
  captureSummaryFrame,
  captureTreeFrame,
  diffGolden,
  displayWidth,
  goldenName,
  hasBareCsiTail,
  isGoldenUpdateMode,
  readOrWriteGolden,
  stripAnsi,
  tokenizeAnsi,
  warn,
} from "./visual-qa-harness.ts";

const ESC = String.fromCharCode(27);

// ---------------------------------------------------------------------------
// T1 — tokenizer + primitives
// ---------------------------------------------------------------------------
describe("visual-qa tokenizer", () => {
  test("maps each known SGR code to a readable marker", () => {
    const cases: ReadonlyArray<[string, string]> = [
      [`${ESC}[0m`, "⟨reset⟩"],
      [`${ESC}[1m`, "⟨bold⟩"],
      [`${ESC}[2m`, "⟨dim⟩"],
      [`${ESC}[22m`, "⟨dim-off⟩"],
      [`${ESC}[31m`, "⟨red⟩"],
      [`${ESC}[32m`, "⟨green⟩"],
      [`${ESC}[33m`, "⟨amber⟩"],
      [`${ESC}[36m`, "⟨cyan⟩"],
      [`${ESC}[95m`, "⟨pink⟩"],
    ];
    for (const [code, marker] of cases) {
      expect(tokenizeAnsi(`${code}text${ESC}[0m`)).toBe(`${marker}text⟨reset⟩`);
    }
  });

  test("drops cursor-control escapes and never leaks a raw escape byte", () => {
    const raw = `${ESC}[4A${ESC}[0J${ESC}[1m${ESC}[36m╭─ LANDO OPS ─╮${ESC}[0m`;
    const tokenized = tokenizeAnsi(raw);
    expect(tokenized).toBe("⟨bold⟩⟨cyan⟩╭─ LANDO OPS ─╮⟨reset⟩");
    expect(tokenized).not.toContain(ESC);
  });

  test("labels an unknown SGR code instead of leaking it", () => {
    expect(tokenizeAnsi(`${ESC}[7mx${ESC}[0m`)).toBe("⟨sgr:7⟩x⟨reset⟩");
  });

  test("fails when stdout contains ]m that is not part of a valid CSI", () => {
    expect(hasBareCsiTail(`${ESC}[32mok${ESC}[0m`)).toBe(false);
    expect(hasBareCsiTail("install /tmp/lando-alpha-eval[redacted]m")).toBe(true);
    expect(hasBareCsiTail("redacted]m")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S1 — task-tree golden frames
// ---------------------------------------------------------------------------
describe("task-tree visual golden frames", () => {
  for (const fixture of TREE_FIXTURES) {
    for (const columns of fixture.widths) {
      test(`${fixture.id} @ ${columns} cols matches its committed golden`, () => {
        const captured = captureTreeFrame(fixture.events, columns);
        expect(hasBareCsiTail(captured.styled)).toBe(false);
        // The golden never contains a raw escape byte (readable in CI diffs).
        expect(captured.tokenized).not.toContain(ESC);
        // Width invariant is asserted on the stripped raw frame, not the tokens.
        for (const line of captured.lines) {
          expect(displayWidth(line), `line over ${columns} cols:\n${line}`).toBeLessThanOrEqual(columns);
        }
        const name = goldenName("tree", fixture.id, columns);
        const golden = readOrWriteGolden(name, captured.tokenized);
        if (captured.tokenized !== golden) {
          throw new Error(diffGolden(name, golden, captured.tokenized, columns));
        }
        expect(captured.tokenized).toBe(golden);
      });
    }
  }

  test("every tree golden frame carries the spaceship-console language", () => {
    const captured = captureTreeFrame(TREE_FIXTURES.find((f) => f.id === "success")?.events ?? [], 100);
    expect(stripAnsi(captured.styled)).toContain("╭─ App online");
    expect(captured.styled).toContain("✓");
    expect(captured.tokenized).toContain("⟨green⟩");
    expect(captured.tokenized).toContain("⟨pink⟩");
  });

  test("keeps task-tree titles and left-rail pink around semantic content", () => {
    // Given the live setup task tree with a compact running footer.
    const fixture = TREE_FIXTURES.find((candidate) => candidate.id === "setup-plan");
    const captured = captureTreeFrame(fixture?.events ?? [], 100);
    const lines = captured.tokenized.split("\n");
    const online = lines.find((line) => line.includes("│") && line.includes("✓"));
    const footer = lines.find((line) => line.includes("running"));

    // When the frame is styled, then pink left-rail chrome stays isolated from status colors.
    expect(lines[0]?.startsWith("⟨pink⟩╭─⟨reset⟩⟨bold⟩ Setting up Lando runtime")).toBe(true);
    expect(lines[0]?.endsWith("╮⟨reset⟩")).toBe(false);
    expect(online?.startsWith("⟨pink⟩│⟨reset⟩⟨green⟩ ")).toBe(true);
    expect(online?.endsWith("⟨reset⟩⟨pink⟩│⟨reset⟩")).toBe(false);
    expect(footer?.startsWith("⟨pink⟩╰─⟨reset⟩⟨dim⟩ ")).toBe(true);
    expect(footer).not.toContain("⟨dim⟩⟨pink⟩");
    expect(footer).not.toContain("⟨dim-off⟩⟨reset⟩⟨pink⟩─");
    expect(footer?.endsWith("╯⟨reset⟩")).toBe(false);
  });

  test("tokenizes a spinning glyph as pink and the running label as cyan", () => {
    const glyph = SPINNER_FRAMES[0] ?? "⠋";
    const styled = styleFrame([`│ ${glyph} appserver`], true);
    expect(tokenizeAnsi(styled[0] ?? "")).toBe(`⟨pink⟩│⟨reset⟩⟨pink⟩ ${glyph}⟨reset⟩⟨cyan⟩ appserver⟨reset⟩`);
  });
});

// ---------------------------------------------------------------------------
// S2 — grouped summary golden frames
// ---------------------------------------------------------------------------
describe("summary visual golden frames", () => {
  for (const fixture of SUMMARY_FIXTURES) {
    for (const columns of fixture.widths) {
      test(`${fixture.id} @ ${columns} cols matches its committed golden`, () => {
        const captured = captureSummaryFrame(fixture.doc, columns);
        expect(hasBareCsiTail(captured.styled)).toBe(false);
        expect(captured.tokenized).not.toContain(ESC);
        // Open-right rail summaries stay within width and never emit right-side box walls.
        for (const line of captured.lines) {
          expect(displayWidth(line), `line over ${columns} cols:\n${line}`).toBeLessThanOrEqual(columns);
          expect(line).not.toMatch(/[╮╯┤]/u);
        }
        const name = goldenName("summary", fixture.id, columns);
        const golden = readOrWriteGolden(name, captured.tokenized);
        if (captured.tokenized !== golden) {
          throw new Error(diffGolden(name, golden, captured.tokenized, columns));
        }
        expect(captured.tokenized).toBe(golden);
      });
    }
  }

  test("redaction markers pass through verbatim into the golden", () => {
    const captured = captureSummaryFrame(
      SUMMARY_FIXTURES.find((f) => f.id === "setup-readiness-redaction")?.doc ?? {
        title: "x",
        sections: [],
      },
      100,
    );
    expect(captured.tokenized).toContain("[redacted]");
  });

  test("compact verdict fixture omits panel rail chrome while staying within width", () => {
    const fixture = SUMMARY_FIXTURES.find((f) => f.id === "compact-verdict");
    if (fixture === undefined) throw new Error("missing compact-verdict fixture");
    const captured = captureSummaryFrame(fixture.doc, 80);
    expect(captured.tokenized).not.toContain("╭─");
    expect(captured.tokenized).not.toContain("╰─");
    expect(captured.tokenized).toContain("✓ Config updated");
    expect(captured.tokenized).toContain("~ telemetry.enabled");
  });
});

// ---------------------------------------------------------------------------
// S3 — readable diff classifies all four regression classes
// ---------------------------------------------------------------------------
describe("readable golden diff", () => {
  test("classifies a color-token regression", () => {
    const golden = "⟨green⟩│ [ONLINE] app │⟨reset⟩";
    const drifted = "⟨amber⟩│ [ONLINE] app │⟨reset⟩";
    const out = diffGolden("color", golden, drifted, 16);
    expect(out).toContain("color-token");
    expect(out).toContain("ruler:");
  });

  test("classifies a spacing regression", () => {
    const golden = "│ [OK] app     │";
    const drifted = "│ [OK] app  │";
    const out = diffGolden("spacing", golden, drifted, 16);
    expect(out).toContain("spacing");
  });

  test("classifies a truncation regression", () => {
    const golden = "│ a very long label that is cl… │";
    const drifted = "│ a very long label that is clipped here │";
    const out = diffGolden("truncation", golden, drifted, 32);
    expect(out).toContain("truncation");
  });

  test("classifies a wide-character regression", () => {
    const golden = "│ 你好世界 service │";
    const drifted = "│ 你好世 service │";
    const out = diffGolden("wide", golden, drifted, 20);
    expect(out).toContain("wide-character");
  });

  test("reports no regression classes when the frames match", () => {
    const out = diffGolden("same", "a", "a", 4);
    expect(out).toContain("regression classes: none");
  });
});

// ---------------------------------------------------------------------------
// S4 — provider-free pipeline using TestRuntimeProvider + injected events
// ---------------------------------------------------------------------------
describe("provider-free injected-event pipeline", () => {
  test("renders a decorated TTY frame from injected events with TestRuntimeProvider in scope", async () => {
    // TestRuntimeProvider is a pure in-memory provider: no real container
    // runtime, network, or host mutation is reachable from this gate.
    const provider = makeTestRuntimeProvider();
    const available = await Effect.runPromise(provider.isAvailable);
    expect(available).toBe(true);
    // A service-less plan is the smallest plan the provider contract admits; applying it
    // changes nothing, and destroying it afterwards leaves no applied state behind.
    const appRoot = AbsolutePath.make("/tmp/lando-renderer-visual-qa");
    const plan = makeAppPlanFixture({
      id: AppId.make("visual-qa"),
      name: "visual-qa",
      slug: "visual-qa",
      root: appRoot,
      provider: ProviderId.make(provider.id),
      services: {},
      identity: { appRoot, ownerKey: appIdentityKey("owner", appRoot) },
    });
    const applied = await Effect.runPromise(Effect.scoped(provider.apply(plan, { reconcile: false })));
    expect(applied).toEqual({ changed: false, createdVolumes: [] });
    const destroyed = await Effect.runPromise(
      provider.bringDown({ app: plan.id }, { containers: "remove", volumes: false }),
    );
    expect(destroyed).toEqual({ kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 } });

    const io = {
      ...createBufferedRendererIO({ isTTY: true, terminalColumns: 100 }),
      externalOutputStream: process.stdout,
    };
    const events = TREE_FIXTURES.find((f) => f.id === "build-failure")?.events ?? [];
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      for (const event of events) yield* service.publish(event);
      yield* Effect.sleep("20 millis");
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(
            Layer.provideMerge(
              makeLandoEventConsumer(io, {
                createLiveRegion: async () => ({
                  commitScrollback: (line) => io.writeStdout(`${line}\n`),
                  rememberScrollback: () => {},
                  setFooter: (lines) => io.writeStdout(`${lines.join("\n")}\n`),
                  clearFooter: () => {},
                  requestLive: () => {},
                  dropLive: () => {},
                  enterFullTail: () => {},
                  exitFullTail: async () => {},
                  dispose: async () => {},
                }),
                raiseInterrupt: () => {},
              }),
              LandoEventService.layer,
            ),
          ),
        ),
      ),
    );
    expect(io.stdout()).toContain(ESC); // decorated ANSI in TTY mode
    expect(stripAnsi(io.stdout())).toContain("╭─ Building app dependencies");
    expect(stripAnsi(io.stdout())).toContain("✗");
  });
});

// ---------------------------------------------------------------------------
// S5 — machine modes stay undecorated (regression fixtures only)
// ---------------------------------------------------------------------------
describe("undecorated machine-mode regression fixtures", () => {
  const events = TREE_FIXTURES.find((f) => f.id === "build-failure")?.events ?? [];

  test("json renderer stays plain NDJSON with no spaceship styling", async () => {
    const io = createBufferedRendererIO();
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      for (const event of events) yield* service.publish(event);
      yield* Effect.sleep("20 millis");
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(
          Effect.provide(Layer.provideMerge(RendererRuntime.layerJson(io), LandoEventService.layer)),
        ),
      ),
    );
    const lines = io.stderrLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
      expect(line).not.toContain("LANDO OPS");
      expect(line).not.toContain("╭─");
      expect(line).not.toContain(ESC);
    }
    expect(io.stdout()).toBe("");
  });

  test("plain non-TTY fallback emits no ANSI and no panel framing", () => {
    const io = createBufferedRendererIO();
    renderPlain(io, [...events, warn("runtime bundle checksum is using a placeholder")]);
    const out = io.stderr();
    expect(io.stdout()).toBe("");
    expect(out).not.toContain(ESC);
    expect(out).not.toContain("LANDO OPS");
    expect(out).not.toContain("╭─");
    expect(out).toContain("⚠ runtime bundle checksum is using a placeholder");
  });

  test("non-TTY lando renderer degrades to undecorated output", async () => {
    const io = createBufferedRendererIO({ isTTY: false });
    const program = Effect.gen(function* () {
      const service = yield* EventService;
      for (const event of events) yield* service.publish(event);
      yield* Effect.sleep("20 millis");
    });
    await Effect.runPromise(
      Effect.scoped(
        program.pipe(Effect.provide(Layer.provideMerge(makeLandoEventConsumer(io), LandoEventService.layer))),
      ),
    );
    expect(io.stderr()).not.toContain(ESC);
    expect(io.stderr()).not.toContain("╭─");
    expect(io.stderr()).toContain("complete");
    expect(io.stdout()).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Guardrail — the gate is never silently regenerating goldens in CI.
// ---------------------------------------------------------------------------
describe("visual-qa gate discipline", () => {
  test("golden update mode is opt-in only", () => {
    expect(isGoldenUpdateMode()).toBe(process.env.LANDO_UPDATE_VISUAL_QA === "1");
  });
});
