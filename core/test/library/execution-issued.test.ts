import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AbsolutePath } from "@lando/core/schema";
import { Effect, References, Tracer } from "effect";
import { runIssuedExecProof } from "../../src/app/runtime";

test("only the exact App issued by the owning retained open reaches the inert exec receiver once", async () => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-issued-"))));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const reject = () => {
    throw new Error("Unexpected external I/O during issued App proof");
  };
  const guards = [
    spyOn(Bun, "spawn").mockImplementation(reject),
    spyOn(Bun, "spawnSync").mockImplementation(reject),
    spyOn(Bun, "connect").mockImplementation(reject),
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(reject, { preconnect: reject })),
  ];
  onTestFinished(() => {
    for (const guard of guards) guard.mockRestore();
  });

  const spans: string[] = [];
  const tracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  const evidence = await Effect.runPromise(
    Effect.scoped(runIssuedExecProof(root)).pipe(
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provideService(References.TracerEnabled, true),
    ),
  );
  expect(evidence).toEqual({
    dispatch: 1,
    exits: 1,
    foreign: true,
    sibling: true,
    replay: true,
    repeatedProofRefused: true,
    span: true,
    masked: true,
    lateIssuanceRefused: true,
  });
  expect(spans.filter((name) => name === "LandoRuntime.open")).toHaveLength(2);
  expect(spans.filter((name) => name === "LandoRuntime.app")).toHaveLength(4);
  expect(spans).toContain("AppPlacement.requireOwningEngine");
  for (const guard of guards) expect(guard).not.toHaveBeenCalled();
});
