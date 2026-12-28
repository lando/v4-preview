import { expect, test } from "bun:test";
import {
  decodeLandofileAuthoringLayer,
  decodeLandofileLayer,
  mergeLandofiles,
  override,
  reset,
} from "@lando/sdk/landofile";
import { Effect } from "effect";
import { planLayerDeltas } from "../src/layer-delta.ts";
import { replayDecodedDeltas } from "../src/layer-delta-replay.ts";

test("mapping removals preserve every decoded prefix without relocation", () => {
  const desired = [
    { services: { web: { environment: { OLD: "old", KEEP: "yes" } }, cache: { image: "redis" } } },
    { services: { web: { environment: { KEEP: "yes" } } } },
  ];
  const plan = planLayerDeltas(
    {},
    desired.map((value, index) => ({ layer: index === 0 ? "dist" : "local", desired: value })),
  );
  expect(plan[1]?.fragment).toEqual({
    services: { cache: reset(), web: { environment: { OLD: reset() } } },
  });
  let effective = {};
  for (const [index, layer] of plan.entries()) {
    effective = mergeLandofiles([
      effective,
      Effect.runSync(decodeLandofileLayer("fragment.yml", layer.fragment)),
    ]);
    expect(effective).toEqual(desired[index] ?? {});
  }
});

test("keyed collection removal becomes a native override", () => {
  const plan = planLayerDeltas({}, [
    { layer: "dist", desired: { services: { web: { routes: ["a.test", "b.test"] } } } },
    { layer: "local", desired: { services: { web: { routes: ["b.test"] } } } },
  ]);
  expect(plan[1]?.fragment).toEqual({ services: { web: { routes: override(["b.test"]) } } });
});

test("decoded replay rejects an invalid desired prefix rather than proving raw replay", () => {
  const desired = { services: { db: { creds: { user: 7 } } } };
  expect(() =>
    Effect.runSync(replayDecodedDeltas([{ layer: "dist", desired, fragment: desired }], "fold")),
  ).toThrow();
});

test("decoded replay keeps a valid partial credential delta narrow", () => {
  const first = { services: { db: { creds: { user: "app", password: "old", database: "app" } } } };
  const second = { services: { db: { creds: { user: "app", password: "new", database: "app" } } } };
  const prefixes = [
    { layer: "dist" as const, desired: first },
    { layer: "canonical" as const, desired: second },
  ];
  const emitted = planLayerDeltas({}, prefixes);
  const layers = Effect.runSync(replayDecodedDeltas(emitted, "fold"));
  expect(layers[1]?.fragment).toEqual({ services: { db: { creds: { password: "new" } } } });
  let effective = {};
  for (const [index, layer] of layers.entries()) {
    effective = mergeLandofiles([
      effective,
      Effect.runSync(decodeLandofileLayer(layer.layer, layer.fragment)),
    ]);
    expect<unknown>(effective).toEqual(prefixes[index]?.desired);
  }
});

test("legacy assignment replacements drop names omitted from the desired prefix", () => {
  const first = {
    services: { web: { environment: ["OLD=1"], labels: { old: "1" }, build: { args: ["OLD=1"] } } },
  };
  const second = {
    services: { web: { environment: { NEW: "2" }, labels: ["new"], build: { args: ["NEW=2"] } } },
  };
  const prefixes = [
    { layer: "dist" as const, desired: first },
    { layer: "canonical" as const, desired: second },
  ];
  const layers = Effect.runSync(replayDecodedDeltas(planLayerDeltas({}, prefixes), "fold"));
  expect(mergeLandofiles(layers.map(({ fragment }) => fragment))).toEqual(second);
});

test("three decoded prefixes preserve an existing assignment list and remove obsolete names", () => {
  const first = { services: { web: { environment: ["OLD=1", "KEEP=2"] } } };
  const existing = { layer: "dist" as const, fragment: first };
  const prefixes = [
    {
      layer: "canonical" as const,
      desired: { services: { web: { environment: { KEEP: "2", NEW: "3" } } } },
    },
    { layer: "local" as const, desired: { services: { web: { environment: ["NEW=4"] } } } },
  ];
  const layers = Effect.runSync(replayDecodedDeltas(planLayerDeltas(first, prefixes), "fold", [existing]));
  expect(layers.map(({ layer }) => layer)).toEqual(["canonical", "local"]);
  expect(layers[0]?.fragment).toEqual({ services: { web: { environment: { OLD: reset(), NEW: "3" } } } });
  const desired = [first, ...prefixes.map(({ desired }) => desired)];
  let effective = {};
  for (const [index, layer] of [existing, ...layers].entries()) {
    const decoded = Effect.runSync(decodeLandofileAuthoringLayer(layer.layer, layer.fragment, effective));
    effective = mergeLandofiles([effective, decoded]);
    expect<unknown>(effective).toEqual(desired[index]);
  }
});
