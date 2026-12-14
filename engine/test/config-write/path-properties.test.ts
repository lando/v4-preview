import { expect, test } from "bun:test";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { Arbitrary, Result, Schema } from "effect";
import { checkProperty } from "../../../test/property.ts";
import { getAtPath, resolveSelector, setAtPath, unsetAtPath } from "../../src/config-write/dot-path.ts";
import { selectedEntryRefusal } from "../../src/config-write/selected-entry.ts";
import { parseConfigPath, resolveSetPath, selectConfigValue } from "../../src/config-write/selector.ts";

const key = Schema.Union([
  Schema.String,
  Schema.Literals(["", "0", "1", "01", "+", "a=b", "a.b", '"', "\\", "[0]", "__proto__", "constructor"]),
]);
const segment = Arbitrary.schema(
  Schema.Union([
    key,
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
    Schema.Literals([0, 1, Number.MAX_SAFE_INTEGER]),
  ]),
);
const smallSegment = Arbitrary.schema(
  Schema.Union([key, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))]),
);
const leaf = Arbitrary.schema(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]));

test("formatted non-empty paths resolve unchanged through parseConfigPath and resolveSelector even against nested arrays", () =>
  checkProperty(
    Arbitrary.array(segment, { minLength: 1, maxLength: 8 }),
    { seed: 2606, runs: 3000 },
    (path) => {
      const formatted = formatValidationIssuePath(path);
      expect(parseConfigPath(formatted, "/app/.lando.yml"), formatted).toEqual(Result.succeed(path));
      expect(parseConfigPath(formatted, "/app/.lando.yml", "set"), formatted).toEqual(Result.succeed(path));
      expect(resolveSelector([[["leaf"]]], formatted), formatted).toStrictEqual({
        _tag: "Resolved",
        path,
        selected: [],
      });
    },
  ));

test("resolves chained matches at concrete indices and only appends at a final set marker", () => {
  const offset = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })));
  const file = "/app/.lando.yml";
  return checkProperty(
    Arbitrary.all([Arbitrary.schema(key), Arbitrary.schema(key), offset, offset, leaf]),
    { seed: 2609, runs: 128 },
    ([group, id, outerIndex, innerIndex, value]) => {
      const name = `group[${group}]`;
      const field = `id[${group}]`;
      const picked = { [field]: id, values: [value] };
      const twinId = `${id} stepped aside`;
      const twin = { [field]: twinId };
      const entries = [...Array.from({ length: innerIndex }, () => ({ [field]: null })), picked, twin, twin];
      const root = {
        [name]: [
          ...Array.from({ length: outerIndex }, () => ({ name: `${group}!` })),
          { name: group, entries },
        ],
      };
      const list = `[${JSON.stringify(name)}][name=${JSON.stringify(group)}].entries`;
      const listPath = [name, outerIndex, "entries"];
      const match = (candidate: string) => `${list}[${JSON.stringify(field)}=${JSON.stringify(candidate)}]`;
      const chosen = match(id);
      const valuePath = [...listPath, innerIndex, "values"];
      const selected = [
        { position: 1, field: "name", value: group },
        { position: 3, field, value: id },
      ];

      expect(selectConfigValue(root, `${chosen}.values[0]`, file)).toEqual(Result.succeed(value));
      const append = `${chosen}.values[+]`;
      expect(parseConfigPath(append, file, "set")).toEqual(Result.succeed([name, 0, "entries", 0, "values"]));
      const target = resolveSetPath(root, append, file);
      expect(target, append).toEqual(Result.succeed({ _tag: "Resolved", path: [...valuePath, 1], selected }));
      const appended = setAtPath(root, Result.getOrThrow(target).path, id);
      expect(getAtPath(appended, listPath), append).toStrictEqual([
        ...entries.slice(0, innerIndex),
        { ...picked, values: [value, id] },
        twin,
        twin,
      ]);
      expect(selectConfigValue(root, append, file)).toEqual(Result.succeed(undefined));

      for (const [selector, verb] of [
        [append, "address"],
        [`${append}.leaf`, "set"],
      ] as const) {
        const result = parseConfigPath(selector, file, verb);
        expect(result, `${verb} must refuse append selector ${selector}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LandofileWriteValidationError", path: selector },
        });
      }
      for (const [selector, reason, path] of [
        [match(twinId), "ambiguous-selector", listPath],
        [match(`${id}!`), "no-match", listPath],
        [`${chosen}.values[2]`, "index-past-end", [...valuePath, 2]],
      ] as const) {
        const result = resolveSetPath(root, selector, file);
        expect(result, `${selector} must fail with ${reason}`).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LandofileWriteValidationError", path: selector, issues: [{ reason, path }] },
        });
      }

      const rename = `${chosen}[${JSON.stringify(field)}]`;
      const renameTarget = Result.getOrThrow(resolveSetPath(root, rename, file));
      const next = setAtPath(root, renameTarget.path, `${id}!`);
      const refusal = selectedEntryRefusal(renameTarget, { next, operation: "set" }, { key: rename, file });
      expect({ refusal }, `${rename} must fail with selected-field-change`).toMatchObject({
        refusal: {
          _tag: "LandofileWriteValidationError",
          path: rename,
          issues: [{ reason: "selected-field-change", path: [...listPath, innerIndex, field] }],
        },
      });
    },
  );
});

test("setAtPath, getAtPath, and unsetAtPath round-trip values at generated formatted paths", () =>
  checkProperty(
    Arbitrary.all([Arbitrary.array(smallSegment, { minLength: 1, maxLength: 5 }), leaf]),
    { seed: 2607, runs: 1500 },
    ([path, leafValue]) => {
      const selector = formatValidationIssuePath(path);
      const updated = setAtPath({}, selector, leafValue);
      expect(getAtPath(updated, selector), selector).toStrictEqual(leafValue);
      expect(Object.getPrototypeOf(updated)).toBe(
        typeof path[0] === "number" ? Array.prototype : Object.prototype,
      );

      const removed = unsetAtPath(updated, selector);
      expect(removed.changed, selector).toBe(true);
      expect(getAtPath(removed.next, selector), selector).toBeUndefined();
    },
  ));
