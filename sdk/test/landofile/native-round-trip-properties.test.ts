import { expect, test } from "bun:test";
import { emitLandofileYaml, override, parseLandofile, reset } from "@lando/sdk/landofile";
import { Arbitrary, Effect, Schema } from "effect";
import { checkProperty } from "../../../test/property.ts";

const expression = Arbitrary.schema(
  Schema.Literals([
    "{{ env.FLAG }}",
    '{{ default(env.NOTE, "x: #literal") }}',
    "before $${NAME} / {{{{ env.FLAG }}\nafter",
  ]),
);
const finite = Arbitrary.schema(
  Schema.Union([Schema.Finite, Schema.Literals([-0, 0, -1e21, 1e-7, -Number.MIN_VALUE, Number.MAX_VALUE])]),
);
const operation = Arbitrary.schema(Schema.Literals(["plain", "override", "reset"]));

test("native Landofile YAML preserves merge brands, expression text, signed numbers and list order", () =>
  checkProperty(
    Arbitrary.all([
      finite,
      expression,
      Arbitrary.array(Arbitrary.all([operation, expression]), { minLength: 2, maxLength: 5 }),
      Arbitrary.schema(Schema.Boolean),
    ]),
    { seed: 2610, runs: 128 },
    ([number, text, rows, sortKeys]) => {
      const value = {
        services: {
          web: {
            type: "compose",
            environment: override({ TEXT: text, NUMBER: override(number), OBSOLETE: reset() }),
            logs: rows.map(([operation, label], index) => ({
              label: operation === "override" ? override(label) : operation === "reset" ? reset() : label,
              id: `log-${rows.length - index}`,
              path: `/var/log/run-${index}`,
            })),
          },
        },
      };
      const content = emitLandofileYaml(value, { sortKeys });
      const parsed = Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content }));
      expect(parsed).toStrictEqual(value);
    },
  ));
