import { Effect, Schema, SchemaTransformation } from "effect";
import { numberText } from "../yaml/index.ts";
import { ASSIGNABLE_ENVIRONMENT_NAME, EQUALS_IN_ENVIRONMENT_NAME } from "./environment-name.ts";
import { Environment, EnvironmentValue } from "./environment-value.ts";
import { assignmentMerge } from "./layer-merge.ts";
import { indexedPropertyNameCheck, propertyNameCheckedRecord } from "./property-name-check.ts";
import { admitsSecretReference } from "./secret-site-annotation.ts";

const DESCRIPTION =
  "Environment variables as a map (KEY: value) or a Compose-style KEY=value list. Names must be nonempty, cannot contain =, and cannot be __proto__. Bare entries and null values are rejected.";

const emptyName = "Environment names cannot be empty.";
const reservedName =
  'The key "__proto__" is reserved and cannot be used in an environment map. Choose another name.';

/** Map keys reach the runtime as NAME=value, so a key containing = is refused at the key. */
export const assignableEnvironmentNames = indexedPropertyNameCheck(
  ASSIGNABLE_ENVIRONMENT_NAME,
  EQUALS_IN_ENVIRONMENT_NAME.message,
  EQUALS_IN_ENVIRONMENT_NAME.reason,
);

export const EnvironmentAssignment = admitsSecretReference(
  Schema.String.check(
    Schema.makeFilter<string>((entry) => entry.includes("="), {
      message: "Lando does not pass host variables through by name. Use KEY=value or the map form.",
      "lando/issue-reason": "environment.bare-entry",
      toJsonSchema: () => ({ pattern: /=/u.source }),
    }),
    Schema.isPattern(/^(?!=)/u, { message: emptyName, "lando/issue-reason": "environment.empty-name" }),
    Schema.isPattern(/^(?!__proto__=)/u, {
      message: reservedName,
      "lando/issue-reason": "environment.reserved-name",
    }),
  ),
  "binding",
);

const EnvironmentMapInput = propertyNameCheckedRecord(
  Schema.Record(
    Schema.String,
    Schema.Union([EnvironmentValue, Schema.Finite, Schema.Boolean]).annotate({
      message: "Supply a concrete environment value; host-environment interpolation is unsupported.",
      "lando/union-failure-reason": (input: unknown) =>
        input === null ? "environment.null-value" : undefined,
    }),
  ).annotate({ expected: "a map or a list of KEY=VALUE strings" }),
  indexedPropertyNameCheck(/^[\s\S]/u, emptyName, "environment.empty-name"),
  indexedPropertyNameCheck(/^(?!__proto__(?![\s\S]))/u, reservedName, "environment.reserved-name"),
  assignableEnvironmentNames,
);

export const ComposeEnvironmentInput = Schema.Union([
  EnvironmentMapInput,
  Schema.Array(EnvironmentAssignment),
])
  .annotate({ description: DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      Environment,
      SchemaTransformation.transformEffect({
        decode: (input) =>
          Effect.succeed(
            Object.fromEntries(
              Array.isArray(input)
                ? input.map((entry) => {
                    const separator = entry.indexOf("=");
                    return [entry.slice(0, separator), entry.slice(separator + 1)] as const;
                  })
                : Object.entries(input).map(
                    ([key, value]) =>
                      [
                        key,
                        typeof value === "number"
                          ? numberText(value)
                          : typeof value === "object"
                            ? value
                            : String(value),
                      ] as const,
                  ),
            ),
          ),
        encode: (record) => Effect.succeed(record),
      }),
    ),
  )
  .annotate({ description: DESCRIPTION })
  .pipe(
    Schema.annotateEncoded({
      landoAuthoredInput: "ComposeEnvironmentInput",
      ...assignmentMerge("environment"),
    }),
  )
  .annotateKey(assignmentMerge("environment"));

export const ToolingEnvironment = ComposeEnvironmentInput.annotate({
  description: "Environment variables supplied to a tooling task as scalar values.",
});
export type ToolingEnvironment = typeof ToolingEnvironment.Type;
