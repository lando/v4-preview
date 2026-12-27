import { expect, test } from "bun:test";
import {
  mergeValuesWithOrigins,
  override,
  reset,
  valueOriginAt,
  withValueOrigins,
} from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";

const layer = (value: unknown, file: string) => withValueOrigins(value, (path) => ({ file, path }));

test.each(["constructor", "toString", "valueOf", "__proto__"])(
  "merges an absent task named %s without recording a replacement",
  (name) => {
    const lower = layer({ tooling: { [name]: { cmd: "included" } } }, "include.yml");
    const projected = mergeValuesWithOrigins(
      LandofileShape,
      layer({ tooling: { inline: { cmd: "base" } } }, "base.yml"),
      layer({ tooling: { [name]: { description: "local" } } }, "local.yml"),
    );
    const result = mergeValuesWithOrigins(LandofileShape, lower, projected);
    expect(result.value).toEqual({
      tooling: { inline: { cmd: "base" }, [name]: { cmd: "included", description: "local" } },
    });
    expect(valueOriginAt(result.origins, ["tooling", name]).replaced).toBeUndefined();
  },
);

test.each(["constructor", "toString", "valueOf", "__proto__"])(
  "explicit override still replaces a task named %s",
  (name) => {
    const lower = layer({ tooling: { [name]: { cmd: "included" } } }, "include.yml");
    const projected = mergeValuesWithOrigins(
      LandofileShape,
      layer({ tooling: {} }, "base.yml"),
      layer({ tooling: { [name]: override({ description: "local" }) } }, "local.yml"),
    );
    const result = mergeValuesWithOrigins(LandofileShape, lower, projected);
    expect(result.value).toEqual({ tooling: { [name]: { description: "local" } } });
    expect(valueOriginAt(result.origins, ["tooling", name]).replaced).toBe(true);
  },
);

test.each([
  ["single var", { vars: { DROP: reset() } }, { cmd: "included", vars: { KEEP: "include" } }],
  ["whole vars", { vars: reset() }, { cmd: "included" }],
  ["vars override", { vars: override({ OWN: "local" }) }, { cmd: "included", vars: { OWN: "local" } }],
  ["task override", override({ cmd: "local" }), { cmd: "local" }],
])("retains consumed %s boundaries when a projected overlay is composed again", (_case, task, expected) => {
  const lower = layer(
    { tooling: { task: { cmd: "included", vars: { KEEP: "include", DROP: "include" } } } },
    "include.yml",
  );
  const projected = mergeValuesWithOrigins(
    LandofileShape,
    layer({}, "empty"),
    layer({ tooling: { task } }, "local.yml"),
  );
  const result = mergeValuesWithOrigins(LandofileShape, lower, projected);
  expect(result.value).toEqual({ tooling: { task: expected } });
  expect(valueOriginAt(result.origins, ["tooling", "task"]).source.file).toBe("local.yml");
});

test("retains a task form replacement through a later object merge", () => {
  const scalar = layer({ tooling: { task: "echo scalar" } }, "base.yml");
  const object = layer({ tooling: { task: { cmd: "echo object" } } }, "local.yml");
  const projected = mergeValuesWithOrigins(LandofileShape, scalar, object);
  const higher = mergeValuesWithOrigins(
    LandofileShape,
    projected,
    layer({ tooling: { task: { description: "user" } } }, "user.yml"),
  );
  const result = mergeValuesWithOrigins(
    LandofileShape,
    layer({ tooling: { task: { vars: { OLD: "include" } } } }, "include.yml"),
    higher,
  );
  expect(result.value).toEqual({ tooling: { task: { cmd: "echo object", description: "user" } } });
  expect(valueOriginAt(result.origins, ["tooling", "task"]).replaced).toBe(true);
});

test.each([
  {
    field: "extensions",
    lower: ["pdo"],
    clear: override(["redis"]),
    higher: ["soap"],
    expected: ["redis", "soap"],
  },
  { field: "extensions", lower: ["pdo"], clear: [], higher: ["soap"], expected: ["soap"] },
  ...[["http:81"], ["api=http:81", "api=https:443"]].map((endpoints) => ({
    field: "endpoints",
    lower: ["old=http:80"],
    clear: override(endpoints),
    higher: ["new=https:443"],
    expected: ["new=https:443"],
  })),
  { field: "environment", lower: ["OLD=1"], clear: [], higher: ["NEW=2"], expected: { NEW: "2" } },
])("regrouping $field preserves $clear before a later merge", ({ field, lower, clear, higher, expected }) => {
  const service = (value: unknown) => ({ services: { web: { [field]: value } } });
  const cleared = mergeValuesWithOrigins(
    LandofileShape,
    layer({}, "empty"),
    layer(service(clear), "base.yml"),
  );
  const projected = mergeValuesWithOrigins(LandofileShape, cleared, layer(service(higher), "local.yml"));
  const result = mergeValuesWithOrigins(LandofileShape, layer(service(lower), "include.yml"), projected);
  expect(result.value).toEqual(service(expected));
  expect(valueOriginAt(result.origins, ["services", "web", field]).replaced).toBe(true);
});
