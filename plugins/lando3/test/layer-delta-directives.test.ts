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
    desired.map((value, index) => ({ layer: index === 0 ? "dist" : "local", sourceIds: [], desired: value })),
  );
  expect(plan.emitted[1]?.fragment).toEqual({
    services: { cache: reset(), web: { environment: { OLD: reset() } } },
  });
  let effective = {};
  for (const [index, layer] of plan.emitted.entries()) {
    effective = mergeLandofiles([
      effective,
      Effect.runSync(decodeLandofileLayer("fragment.yml", layer.fragment)),
    ]);
    expect(effective).toEqual(desired[index] ?? {});
  }
});

test("decoded prefixes keep established list assignments but remove names lost in the legacy fold", () => {
  const web = (environment: unknown) => ({ services: { web: { environment } } });
  const established = web(["BASE=1", "OLD=old"]);
  const prefixes = [
    { layer: "dist" as const, sourceIds: [], desired: established, existing: established },
    { layer: "canonical" as const, sourceIds: [], desired: web({ BASE: "1", OLD: "old", ADDED: "2" }) },
    { layer: "local" as const, sourceIds: [], desired: web(["ADDED=3"]) },
  ];
  const layers = Effect.runSync(replayDecodedDeltas(prefixes, planLayerDeltas(prefixes).emitted));
  expect(layers[0]?.fragment).toEqual(established);
  expect(layers[1]?.fragment).toEqual(web({ ADDED: "2" }));
  expect(layers[2]?.fragment).toEqual(web({ BASE: reset(), OLD: reset(), ADDED: "3" }));
  const replayed = [];
  let effective: Record<string, unknown> = {};
  for (const layer of layers) {
    const decoded = Effect.runSync(decodeLandofileAuthoringLayer(layer.layer, layer.fragment, effective));
    effective = mergeLandofiles([effective, decoded]);
    replayed.push(effective);
  }
  expect(replayed).toEqual([
    web({ BASE: "1", OLD: "old" }),
    web({ BASE: "1", OLD: "old", ADDED: "2" }),
    web({ ADDED: "3" }),
  ]);
});

test("decoded replay repairs a list that would reintroduce an inherited assignment", () => {
  const base = { services: { web: { environment: { OLD: "1" } } } };
  const local = { services: { web: { environment: ["NEW=2", "KEEP=3"] } } };
  const layers = Effect.runSync(
    replayDecodedDeltas(
      [
        { layer: "dist", sourceIds: [], desired: base },
        { layer: "local", sourceIds: [], desired: local },
      ],
      [
        { layer: "dist", fragment: base },
        { layer: "local", fragment: local },
      ],
    ),
  );
  expect(mergeLandofiles(layers.map(({ fragment }) => fragment))).toEqual({
    services: { web: { environment: { NEW: "2", KEEP: "3" } } },
  });
});

test("keyed collection removal becomes a native override", () => {
  const plan = planLayerDeltas([
    { layer: "dist", sourceIds: [], desired: { services: { web: { routes: ["a.test", "b.test"] } } } },
    { layer: "local", sourceIds: [], desired: { services: { web: { routes: ["b.test"] } } } },
  ]);
  expect(plan.emitted[1]?.fragment).toEqual({ services: { web: { routes: override(["b.test"]) } } });
});

test("decoded replay rejects an invalid desired prefix rather than proving raw replay", () => {
  const desired = { services: { db: { creds: { user: 7 } } } };
  expect(() =>
    Effect.runSync(
      replayDecodedDeltas(
        [{ layer: "dist", sourceIds: [], desired }],
        [{ layer: "dist", fragment: desired }],
      ),
    ),
  ).toThrow();
});

test("decoded replay keeps a valid partial credential delta narrow", () => {
  const first = { services: { db: { creds: { user: "app", password: "old", database: "app" } } } };
  const second = { services: { db: { creds: { user: "app", password: "new", database: "app" } } } };
  const prefixes = [
    { layer: "dist" as const, sourceIds: [], desired: first },
    { layer: "canonical" as const, sourceIds: [], desired: second },
  ];
  const layers = Effect.runSync(replayDecodedDeltas(prefixes, planLayerDeltas(prefixes).emitted));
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
