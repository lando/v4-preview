import { Arbitrary, Context, Effect, Layer, type Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";

import { LandoEvent } from "../events/union.ts";
import {
  type RendererCapabilities,
  type RendererContribution,
  type RendererIO,
  narrationIO,
} from "../renderer/index.ts";
import { EventService, Renderer } from "../services/index.ts";
import { uiDocument, uiRows } from "../ui/index.ts";
import { ContractFailure, requireContract } from "./_shared.ts";

export interface RendererContractHarness {
  readonly contribution: RendererContribution;
  readonly expectedCapabilities: (narrationTTY: boolean) => RendererCapabilities;
}

const chromaticSGR = new RegExp(
  `${String.fromCharCode(27)}\\[(?:\\d+;)*(?:3[0-7]|9[0-7]|4[0-7]|10[0-7]|38;[\\d;]+|48;[\\d;]+)(?:;\\d+)*m`,
  "u",
);

export const runRendererContract = Effect.fnUntraced(function* (harness: RendererContractHarness) {
  const events = yield* EventService;
  const fixtures: LandoEvent[] = [];
  for (const member of LandoEvent.members) {
    const schema: Schema.Schema<LandoEvent> = member;
    const samples = yield* Arbitrary.sampleEffect(Arbitrary.schema(schema), {
      seed: 1401,
      count: 1,
      size: 1,
    }).pipe(
      mapFailures(
        (details) =>
          new ContractFailure({
            message: "Cannot sample built-in renderer event",
            assertion: "every built-in event family is exercised",
            details,
          }),
      ),
    );
    fixtures.push(...samples);
  }
  for (const { isTTY, colorMode } of [
    { isTTY: false, colorMode: "auto" },
    { isTTY: true, colorMode: "auto" },
    { isTTY: false, colorMode: "never" },
    { isTTY: true, colorMode: "never" },
  ] as const) {
    const monochrome = colorMode === "never";
    for (const stdoutIsTTY of [false, true]) {
      let stdout = "";
      let stderr = "";
      const stdoutBytes: number[] = [];
      const stderrBytes: number[] = [];
      const io: RendererIO = {
        isTTY,
        colorMode,
        stdoutIsTTY,
        terminalColumns: 60,
        terminalRows: 20,
        stdoutColumns: 100,
        writeStdout: (chunk) => {
          if (typeof chunk === "string") stdout += chunk;
          else stdoutBytes.push(...chunk);
        },
        writeStderr: (chunk) => {
          if (typeof chunk === "string") stderr += chunk;
          else stderrBytes.push(...chunk);
        },
        subscribeInput: () => () => {},
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(harness.contribution.makeService(io));
          const renderer = Context.get(context, Renderer);
          const initial = renderer.capabilities;
          const expected = harness.expectedCapabilities(isTTY);
          yield* requireContract(
            renderer.id === harness.contribution.id,
            "renderer identity matches contribution",
          );
          yield* requireContract(Object.isFrozen(initial), "capability snapshots are immutable");
          yield* requireContract(
            monochrome
              ? initial.color === false
              : (["color", "interactive", "animation", "notifications"] as const).every(
                  (key) => initial[key] === expected[key],
                ),
            "capabilities honor color mode never and depend on narration, not stdout",
            { initial, isTTY, stdoutIsTTY, colorMode },
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const consumerIO = narrationIO(io);
              yield* requireContract(
                !("writeStdout" in consumerIO) && !("writeStdoutBytes" in consumerIO),
                "event consumers receive narration-only IO without stdout writers",
                { keys: Object.keys(consumerIO) },
              );
              yield* Layer.build(harness.contribution.makeEventConsumer(consumerIO));
              for (const event of fixtures) yield* events.publish(event);
              yield* renderer.message.info("imperative-info");
              yield* renderer.message.warn("imperative-warn");
              yield* renderer.message.error("imperative-error", "remediation");
            }),
          );
          yield* requireContract(stdout === "", "published events and message narration never write stdout", {
            stdout,
          });
          yield* requireContract(stderr.length > 0, "narration reaches stderr");
          if (monochrome) {
            yield* requireContract(
              !chromaticSGR.test(stderr + new TextDecoder().decode(Uint8Array.from(stderrBytes))),
              "color mode never suppresses chromatic SGR in every sampled event's narration",
              { isTTY, stdoutIsTTY },
            );
          }
          const current = renderer.capabilities;
          if (monochrome)
            yield* requireContract(current.color === false, "color mode never survives narration");
          yield* requireContract(Object.isFrozen(current), "updated capability snapshots remain immutable");
          yield* requireContract(
            (!initial.color || current.color) &&
              (!initial.interactive || current.interactive) &&
              (!initial.animation || current.animation) &&
              (!initial.notifications || current.notifications),
            "capability promotion is monotonic",
          );
          if (["lando", "plain", "json", "verbose"].includes(renderer.id)) {
            yield* requireContract(current === initial, "built-in capability snapshot stays fixed");
          }
          const payload = "alpha\nbeta\npartial";
          yield* renderer.output.stdout("alpha\nbeta\n");
          yield* renderer.output.stdout("partial");
          yield* requireContract(
            stdout === payload,
            "stdout output preserves multiline and partial payload bytes",
            { stdout },
          );
          const before = stderr;
          yield* renderer.output.stderr("diagnostic\npartial");
          yield* requireContract(
            stderr === `${before}diagnostic\npartial`,
            "stderr output is verbatim passthrough",
          );
          const bytes = new Uint8Array([0xff, 0, 0x0a, 0xe2, 0x82]);
          yield* renderer.output.stdout(bytes.subarray(0, 3));
          yield* renderer.output.stdout(bytes.subarray(3));
          yield* renderer.output.stderr(bytes);
          yield* requireContract(
            stdout === payload &&
              stdoutBytes.length === bytes.length &&
              bytes.every((byte, index) => stdoutBytes[index] === byte),
            "stdout preserves invalid UTF-8 and final partial bytes without text conversion",
          );
          yield* requireContract(
            stderr === `${before}diagnostic\npartial` &&
              stderrBytes.length === bytes.length &&
              bytes.every((byte, index) => stderrBytes[index] === byte),
            "stderr preserves invalid UTF-8 and final partial bytes without text conversion",
          );
          const beforeDocStdout = stdout;
          const beforeDocStderr = stderr;
          yield* renderer.output.document(
            uiDocument({
              title: "Contract surface",
              tone: "ok",
              blocks: [uiRows([{ label: "service", tone: "ok", value: "running" }])],
              footer: "1 service",
            }),
          );
          const docStdout = stdout.slice(beforeDocStdout.length);
          yield* requireContract(
            docStdout.includes("Contract surface") &&
              docStdout.includes("service") &&
              docStdout.endsWith("\n"),
            "output.document renders declarative UI to stdout with trailing newline",
            { docStdout },
          );
          yield* requireContract(stderr === beforeDocStderr, "default output.document does not write stderr");
          if (monochrome) {
            yield* requireContract(
              !chromaticSGR.test(docStdout),
              "color mode never suppresses chromatic SGR in output.document",
              { isTTY, stdoutIsTTY, docStdout },
            );
          }
          if (!stdoutIsTTY) {
            const beforePlainDoc = stdout;
            yield* renderer.output.document(uiDocument({ title: "Contract surface", tone: "ok" }), {
              plain: "contract-plain-fallback",
            });
            const plainDocStdout = stdout.slice(beforePlainDoc.length);
            yield* requireContract(
              plainDocStdout === "contract-plain-fallback\n",
              "undecorated output.document honors explicit plain fallback",
              { isTTY, stdoutIsTTY, colorMode, plainDocStdout },
            );
          }
        }),
      );
    }
  }
});

export const makeRendererContractSuite = runRendererContract;
