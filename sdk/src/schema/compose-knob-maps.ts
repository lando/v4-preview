import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { mapInputWithPrecheck } from "./map-input.ts";
import { userNamedKeys } from "./user-named-keys.ts";

const RESERVED_KEY_PROPERTY_NAMES = { not: { const: "__proto__" } } as const;

const ComposeScalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]);
export const ComposeScalarMap = Schema.Record(Schema.String, ComposeScalar);
export type ComposeScalarMap = typeof ComposeScalarMap.Type;
const ExtraHostsRecord = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Array(Schema.String)]),
).annotate(userNamedKeys);

const reservedMapKeyFailure = (input: unknown) =>
  Effect.fail(
    new SchemaIssue.InvalidValue(
      {
        message: 'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
      },
      input,
    ),
  );

const reservedMapKeyCheck = Schema.makeFilter(
  (input: unknown) => !(typeof input === "object" && input !== null && Object.hasOwn(input, "__proto__")),
  {
    message: 'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
    toJsonSchema: () => ({ propertyNames: RESERVED_KEY_PROPERTY_NAMES }),
  },
);

const ComposeScalarMapInput = mapInputWithPrecheck(
  ComposeScalarMap,
  reservedMapKeyCheck,
  Schema.Record(
    ComposeScalarMap.key,
    Schema.Union(ComposeScalar.members.map((member) => (member === Schema.Number ? Schema.Finite : member))),
  ),
);

const ComposeExtraHostsMapInput = mapInputWithPrecheck(ExtraHostsRecord, reservedMapKeyCheck);

const splitMappingEntry = (
  entry: string,
  separator: "equals" | "host",
): readonly [string, string] | undefined => {
  // The address can contain colons (IPv6) or equals signs (deferred expression text).
  const index = separator === "host" ? entry.search(/[:=]/) : entry.indexOf("=");
  if (index <= 0 || index === entry.length - 1) return undefined;
  return [entry.slice(0, index), entry.slice(index + 1)];
};

const isStringList = (input: unknown): input is ReadonlyArray<string> =>
  Array.isArray(input) && input.every((entry) => typeof entry === "string");

const COMPOSE_SCALAR_MAP_DESCRIPTION =
  "Scalar key/value map as an object or KEY=value list; canonicalized to a string map.";

export const ComposeScalarMapField = Schema.Union([ComposeScalarMapInput, Schema.Array(Schema.String)])
  .annotate({ description: COMPOSE_SCALAR_MAP_DESCRIPTION })
  .pipe(
    Schema.decodeTo(
      ComposeScalarMap,
      SchemaTransformation.transformEffect({
        decode: (input, _options) => {
          if (!isStringList(input)) return Effect.succeed(input);
          const entries: Array<readonly [string, string]> = [];
          for (const entry of input) {
            const pair = splitMappingEntry(entry, "equals");
            if (pair === undefined) {
              return Effect.fail(
                new SchemaIssue.InvalidValue(
                  { message: "Landofile service map entries must use KEY=value." },
                  input,
                ),
              );
            }
            entries.push(pair);
          }
          const record = Object.fromEntries(entries);
          if (Object.hasOwn(record, "__proto__")) return reservedMapKeyFailure(record);
          return Effect.succeed(record);
        },
        encode: (record) => Effect.succeed(record),
      }),
    ),
  )
  .annotate({ description: COMPOSE_SCALAR_MAP_DESCRIPTION });

export const ComposeSysctlsField = ComposeScalarMapField.annotate({
  description: "Kernel parameters as a Compose scalar map or KEY=value list; canonicalized to a scalar map.",
});

export const ComposeExtraHostsField = Schema.Union([ComposeExtraHostsMapInput, Schema.Array(Schema.String)])
  .pipe(
    Schema.decodeTo(
      ExtraHostsRecord,
      SchemaTransformation.transformEffect({
        decode: (input, _options) => {
          if (!isStringList(input)) return Effect.succeed(input);
          const entries = new Map<string, string | Array<string>>();
          for (const entry of input) {
            const pair = splitMappingEntry(entry, "host");
            if (pair === undefined) {
              return Effect.fail(
                new SchemaIssue.InvalidValue(
                  { message: "Landofile service extra_hosts entries must use HOST=IP or HOST:IP." },
                  input,
                ),
              );
            }
            const [host, address] = pair;
            const existing = entries.get(host);
            if (existing === undefined) {
              entries.set(host, address);
            } else if (typeof existing === "string") {
              entries.set(host, [existing, address]);
            } else {
              existing.push(address);
            }
          }
          const record = Object.fromEntries(entries);
          if (Object.hasOwn(record, "__proto__")) return reservedMapKeyFailure(record);
          return Effect.succeed(record);
        },
        encode: (record) => Effect.succeed(record),
      }),
    ),
  )
  .annotate({
    description:
      "Additional host mappings as a hostname-to-address map or HOST=IP and HOST:IP list; canonicalized to a hostname map.",
  });
