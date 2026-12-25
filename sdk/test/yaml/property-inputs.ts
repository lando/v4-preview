import { yamlRoundTripCorpus } from "@lando/sdk/test";
import { Arbitrary, Schema } from "effect";

const fragment = Arbitrary.schema(
  Schema.Literals([
    ...yamlRoundTripCorpus,
    ...":?#[]{},&*!|>'\"\\%@`~- \t\n\r\0\u007f\u0085\u00a0\u2028\u2029\ufeff",
    "0o7",
    "0b1",
    "1:30",
    "e0",
    "<<",
    "é",
    "日本",
    "🌿",
    "__proto__",
  ]),
);
const ordinary = Arbitrary.schema(Schema.String).pipe(Arbitrary.map((text) => text.toWellFormed()));
const adversarial = Arbitrary.array(fragment, { maxLength: 5 }).pipe(
  Arbitrary.map((parts) => parts.join("")),
);
export const yamlText = Arbitrary.schema(Schema.Boolean).pipe(
  Arbitrary.flatMap((special) => (special ? adversarial : ordinary)),
);

type MappingKeyCase = {
  readonly key: string;
  readonly boundary: { readonly block: number; readonly flow: number } | undefined;
};

const boundaryKey = Arbitrary.all([
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: -2, maximum: 4 }))),
  Arbitrary.schema(Schema.Boolean),
]).pipe(
  // 170 six-character escapes plus quotes leave two characters to the implicit-key boundary.
  Arbitrary.map(([offset, expanded]) => ({
    key: expanded ? `${"\u0085".repeat(170)}${"a".repeat(2 + offset)}` : "A".repeat(1024 + offset),
    boundary: { block: 1024 + offset, flow: 1024 + offset + (expanded ? 0 : 2) },
  })),
);
const ordinaryKey = yamlText.pipe(Arbitrary.map((key) => ({ key, boundary: undefined })));
export const yamlKey = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }))).pipe(
  Arbitrary.flatMap(
    (choice): Arbitrary.Arbitrary<MappingKeyCase> => (choice === 15 ? boundaryKey : ordinaryKey),
  ),
);
