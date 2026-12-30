import { Schema, SchemaParser } from "effect";

/** A closed JSON ledger whose wire and in-memory values have the same shape. */
export const workspaceLedgerSchema = <A>(
  wire: Schema.Codec<A>,
  consistent: (value: A) => boolean,
  expected: string,
) =>
  Schema.declareConstructor<A>()(
    [wire],
    ([wire]) => {
      const decode = SchemaParser.decodeUnknownEffect(wire);
      return (input, _ast, options) =>
        decode(input, { ...options, onExcessProperty: "error", reportInput: false });
    },
    { toCodecJson: () => undefined },
  ).check(
    Schema.makeFilter(consistent, {
      expected,
      // The declaration supplies the parse policy; project the same wire schema for tooling.
      toJsonSchema: () => [
        Schema.toJsonSchemaDocument(wire, {
          onExcessProperty: "error",
          referencePolicy: () => undefined,
        }).schema,
        true,
      ],
    }),
  );
