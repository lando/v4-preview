import { SchemaAST as AST, Schema } from "effect";
import { VARIANT_EXCLUDED_FIELDS } from "../landofile/variant-path.ts";
import { LandofileShape } from "./landofile.ts";
import { type DeriveAuthoringOptions, deriveAuthoringAst } from "./landofile-authoring-ast.ts";
import {
  type AuthoringExpression,
  type AuthoringExpressionExpectedType,
  authoringExpressionSlot,
} from "./landofile-authoring-expression.ts";
import { authoringSelfScope } from "./landofile-authoring-self.ts";
import { authoringWireAst } from "./landofile-authoring-wire.ts";
import type {
  LandofileOverride,
  LandofileOverrideWire,
  LandofileReset,
  LandofileResetWire,
} from "./landofile-directive.ts";
import type { LandofileInertField } from "./landofile-inert-fields.ts";

export { type DeriveAuthoringOptions, deriveAuthoringAst } from "./landofile-authoring-ast.ts";

type OverrideWire<T> = ReturnType<typeof LandofileOverrideWire<Schema.Codec<T>>>["Type"];
type ResetWire = typeof LandofileResetWire.Type;

// ==== Generic wire-tree authoring types
export type AuthoringValue<T> = T extends AuthoringExpression
  ? T
  : T extends string | number | boolean
    ? T | AuthoringExpression
    : T extends readonly unknown[]
      ? { readonly [K in keyof T]: AuthoringValue<T[K]> } | AuthoringExpression
      : T extends object
        ? { readonly [K in keyof T]: AuthoringValue<T[K]> } | AuthoringExpression
        : T;

export type AuthoringEncoded<T> = T extends string
  ? string
  : T extends number | boolean
    ? T | string
    : T extends readonly unknown[]
      ? { readonly [K in keyof T]: AuthoringEncoded<T[K]> } | string
      : T extends object
        ? { readonly [K in keyof T]: AuthoringEncoded<T[K]> } | string
        : T;

type DirectiveAuthoringValue<T> = T extends AuthoringExpression
  ? T
  : T extends readonly unknown[]
    ? { readonly [K in keyof T]: DirectiveAuthoringValue<T[K]> }
    : T extends object
      ? {
          readonly [K in keyof T]:
            | DirectiveAuthoringValue<T[K]>
            | LandofileOverride<DirectiveAuthoringValue<T[K]>>
            | LandofileReset;
        }
      : T;
type DirectiveAuthoringEncoded<T> = T extends readonly unknown[]
  ? { readonly [K in keyof T]: DirectiveAuthoringEncoded<T[K]> }
  : T extends object
    ? {
        readonly [K in keyof T]:
          | DirectiveAuthoringEncoded<T[K]>
          | OverrideWire<DirectiveAuthoringEncoded<T[K]>>
          | ResetWire;
      }
    : T;

export type AuthoringDeepPartial<T> = T extends
  | AuthoringExpression
  | LandofileReset
  | LandofileOverride<unknown>
  | ResetWire
  | OverrideWire<unknown>
  | string
  | number
  | boolean
  ? T
  : T extends readonly unknown[]
    ? { readonly [K in keyof T]: AuthoringDeepPartial<T[K]> }
    : T extends object
      ? { readonly [K in keyof T]?: AuthoringDeepPartial<T[K]> | undefined }
      : T;

// ==== Public schemas retain expression source on their encoded side
export interface LandofileEncoded extends Schema.Codec.Encoded<typeof LandofileShape> {}
export type WithVariants<T, When> = T & {
  readonly variants?: readonly {
    readonly when?: When;
    readonly config: AuthoringDeepPartial<Omit<T, (typeof VARIANT_EXCLUDED_FIELDS)[number]>>;
  }[];
};
// Inert root fields keep their runtime value types: nothing beneath them is an expression site.
type AuthoringRootValue<T extends object> = {
  readonly [K in keyof T]: K extends LandofileInertField ? T[K] : AuthoringValue<T[K]>;
};
export type AuthoringRootEncoded<T extends object> = {
  readonly [K in keyof T]: K extends LandofileInertField ? T[K] : AuthoringEncoded<T[K]>;
};
const slotFor = (kind: AuthoringExpressionExpectedType, admitSecrets = false): AST.AST =>
  authoringExpressionSlot(kind, { admitSecrets }).ast;
const nativeSlotFor = (kind: AuthoringExpressionExpectedType, admitSecrets = false): AST.AST =>
  authoringExpressionSlot(kind, { admitSecrets }).ast;
// Variants are authoring syntax, not fields of the resolved Landofile. Only their
// config is partial: each entry still requires a mapping, even in a fragment.
const landofileAst = (options: DeriveAuthoringOptions) => {
  const root = deriveAuthoringAst(LandofileShape.ast, options);
  const partial = deriveAuthoringAst(LandofileShape.ast, {
    ...options,
    partial: true,
    rootExpression: false,
  });
  if (partial._tag !== "Objects") throw new TypeError("Expected a Landofile mapping");
  const excluded = new Set<PropertyKey>(VARIANT_EXCLUDED_FIELDS);
  const config = new AST.Objects(
    partial.propertySignatures.filter(({ name }) => !excluded.has(name)),
    partial.indexSignatures,
  );
  const entry = Schema.Struct({
    when: Schema.optionalKey(Schema.Union([Schema.Boolean, authoringExpressionSlot("boolean")])).annotateKey({
      description:
        "Evaluated at load time: a boolean or whole-value boolean expression over recipe and env. Defaults to true.",
    }),
    config: Schema.make<Schema.Codec<unknown>>(config).annotateKey({
      description: "Settings to merge when this variant applies.",
    }),
  });
  const variants = Schema.optionalKey(Schema.Array(entry)).annotateKey({
    description: "Conditional overlays applied in order after this file's settings and before higher layers.",
  });
  const extend = (node: AST.AST) =>
    node._tag !== "Objects"
      ? node
      : new AST.Objects(
          [...node.propertySignatures, new AST.PropertySignature("variants", variants.ast)],
          node.indexSignatures,
          node.annotations,
          node.checks,
          node.encoding,
          node.context,
        );
  const extended = root._tag === "Union" ? new AST.Union(root.types.map(extend)) : extend(root);
  return Schema.make<Schema.Codec<unknown>>(extended).check(authoringSelfScope).ast;
};

type ShapeWire = WithVariants<AuthoringRootEncoded<LandofileEncoded>, boolean | string>;
type FragmentWire =
  | WithVariants<
      AuthoringDeepPartial<DirectiveAuthoringEncoded<AuthoringRootEncoded<LandofileEncoded>>>,
      boolean | string
    >
  | string;

const authoringSchema = <A, I>(
  derive: () => AST.AST,
  annotations: Schema.Annotations.Annotations = {},
): Schema.Codec<A, I> =>
  Schema.suspend(() =>
    // The suspension owns the public identifier; its payload must not introduce a second definition.
    Schema.make<Schema.Codec<A, I>>(derive()).annotate({ ...annotations, identifier: undefined }),
  ).annotate(annotations);

// Explicit schema types keep declaration emit from expanding the entire Landofile tree.
export const LandofileAuthoringShape: Schema.Codec<
  WithVariants<AuthoringRootValue<LandofileEncoded>, boolean | AuthoringExpression>,
  ShapeWire
> = authoringSchema(() => landofileAst({ partial: false, rootExpression: false, slotFor }), {
  identifier: "LandofileAuthoringShape",
  title: "Landofile authoring shape",
  description:
    "Complete Landofile authoring values with parsed, unresolved expressions at typed value sites.",
});

export const LandofileAuthoringFragment: Schema.Codec<
  | WithVariants<
      AuthoringDeepPartial<DirectiveAuthoringValue<AuthoringRootValue<LandofileEncoded>>>,
      boolean | AuthoringExpression
    >
  | AuthoringExpression,
  FragmentWire
> = authoringSchema(() => landofileAst({ partial: true, slotFor, directives: true }), {
  identifier: "LandofileAuthoringFragment",
  title: "Landofile authoring fragment",
  description:
    "Recursively partial Landofile authoring values with parsed, unresolved expressions at typed value sites.",
});

export const LandofileAuthoringFragmentNative: Schema.Codec<typeof LandofileAuthoringFragment.Type, unknown> =
  authoringSchema(() =>
    landofileAst({
      partial: true,
      rootExpression: false,
      slotFor: nativeSlotFor,
      directives: true,
      nativeDirectives: true,
    }),
  );

export const LandofileAuthoringShapeWire: Schema.Codec<ShapeWire> = authoringSchema(
  () => authoringWireAst(LandofileAuthoringShape.ast),
  {
    identifier: "LandofileAuthoringShapeWire",
    title: "Landofile authoring shape wire form",
    description: "Complete Landofile authoring wire tree retaining expressions as source strings.",
  },
);

export const LandofileAuthoringFragmentWire: Schema.Codec<FragmentWire> = authoringSchema(
  () => authoringWireAst(LandofileAuthoringFragment.ast),
  {
    identifier: "LandofileAuthoringFragmentWire",
    title: "Landofile authoring fragment wire form",
    description: "Recursively partial Landofile authoring wire tree retaining expressions as source strings.",
  },
);
