import { SchemaAST as AST, Array as Arr, Schema } from "effect";
import {
  authoringSource,
  recordAuthoringSource,
  recordExpressionSlot,
  recordPlainTextAlternative,
} from "./authoring-issue-metadata.ts";
import { authoringSemanticSite } from "./authoring-semantic-site.ts";
import { secretShellFreeTextPattern, shellFreeTextPattern } from "./authoring-text-pattern.ts";
import { SchemaNotCredentialAnnotationId } from "./environment-value.ts";
import { executionSiteSources } from "./execution-site-source.ts";
import {
  type AuthoringExpressionExpectedType,
  type SecretAdmission,
  isPlainAuthoringString,
} from "./landofile-authoring-expression.ts";
import { authoringJsonContainer } from "./landofile-authoring-wire.ts";
import { SchemaExtensionValueAnnotationId, directiveMember } from "./landofile-directive-codec.ts";
import { isInertLandofileValue } from "./landofile-inert-fields.ts";
import { getSecretReferenceSite } from "./secret-site-annotation.ts";
import { SchemaUserNamedKeysAnnotationId } from "./user-named-keys.ts";

export interface DeriveAuthoringOptions {
  readonly partial: boolean;
  readonly slotFor: (kind: AuthoringExpressionExpectedType, admitSecrets?: SecretAdmission) => AST.AST;
  readonly rootExpression?: boolean;
  /** Read every value as data: each field keeps its own schema, with no expression arm or plain-text check. */
  readonly inert?: boolean;
  readonly nativeDirectives?: boolean;
  readonly directives?: boolean;
}

/** `expression` sites admit a slot, `plain` sites only plain text, `inert` values are data as written. */
type ValueMode = "expression" | "plain" | "inert";
const childMode = (mode: ValueMode): ValueMode => (mode === "inert" ? "inert" : "expression");

const caches = new WeakMap<DeriveAuthoringOptions["slotFor"], Map<string, WeakMap<AST.AST, AST.AST>>>();

const union = (members: readonly AST.AST[], annotations?: Schema.Annotations.Annotations): AST.AST =>
  new AST.Union(
    [
      ...new Set(
        members.flatMap((member) =>
          AST.isUnion(member) &&
          Reflect.ownKeys(member.annotations ?? {}).length === 0 &&
          !member.context &&
          member.checks === undefined &&
          member.encoding === undefined
            ? member.types
            : [member],
        ),
      ),
    ],
    undefined,
    annotations,
  );

/** Marks redaction reads. Resolving a checked schema gives its last check's annotations, so read both. */
const redactionMarks = (ast: AST.AST): Schema.Annotations.Annotations =>
  Object.fromEntries(
    [SchemaUserNamedKeysAnnotationId, SchemaNotCredentialAnnotationId].flatMap((id) => {
      const mark = AST.resolve(ast)?.[id] ?? ast.annotations?.[id];
      return mark === undefined ? [] : [[id, mark]];
    }),
  );

const authoringAnnotations = (ast: AST.AST, partial: boolean): Schema.Annotations.Annotations | undefined => {
  const identifier = AST.resolveIdentifier(ast);
  const authored = { ...AST.resolve(ast), ...redactionMarks(ast) };
  if (Reflect.ownKeys(authored).length === 0) return undefined;
  // The strict runtime projection cannot represent fragment expressions or merge directives.
  if (partial) authored.jsonSchemaProjection = undefined;
  if (identifier !== undefined)
    authored.identifier = `${identifier}${partial ? "AuthoringFragment" : "Authoring"}`;
  return authored;
};

const leafKind = (ast: AST.AST): "string" | "number" | "boolean" | undefined => {
  switch (ast._tag) {
    case "String":
    case "TemplateLiteral":
      return "string";
    case "Number":
      return "number";
    case "Boolean":
      return "boolean";
    case "Literal": {
      const kind = typeof ast.literal;
      return kind === "string" || kind === "number" || kind === "boolean" ? kind : undefined;
    }
    default:
      return undefined;
  }
};

export const deriveAuthoringAst = (ast: AST.AST, options: DeriveAuthoringOptions): AST.AST =>
  deriveTree(
    ast,
    options,
    true,
    options.inert === true ? "inert" : (options.rootExpression ?? true) ? "expression" : "plain",
  );

const deriveTree = (
  ast: AST.AST,
  options: DeriveAuthoringOptions,
  semantic: boolean,
  rootMode: ValueMode,
): AST.AST => {
  let variants = caches.get(options.slotFor);
  if (variants === undefined) {
    variants = new Map();
    caches.set(options.slotFor, variants);
  }
  // The completeness probe keeps the site's mode: beneath an inert field it must read data as data.
  const complete =
    (mode: ValueMode) =>
    (source: AST.AST): AST.AST =>
      deriveTree(
        source,
        { partial: false, slotFor: options.slotFor },
        false,
        mode === "inert" ? "inert" : "plain",
      );
  const site = (source: AST.AST, annotations: Schema.Annotations.Annotations | undefined, mode: ValueMode) =>
    authoringSemanticSite(source, options.partial ? complete(mode) : undefined, annotations);
  const derive = (node: AST.AST, mode: ValueMode): AST.AST => {
    const executionSource = executionSiteSources.get(node);
    if (executionSource !== undefined) return derive(executionSource, mode);
    // A partial overlay in the editor is not a partial decoded value. Keep
    // descriptors atomic and share their definitions with the enclosing file.
    if (
      options.partial &&
      !options.directives &&
      /^(?:SecretRef|BoundText|RouteText|StringImportRef)$/u.test(AST.resolveIdentifier(node) ?? "")
    )
      return deriveTree(node, { ...options, partial: false }, semantic, mode);
    const key = `${options.partial}:${mode}:${options.directives === true}:${options.nativeDirectives === true}:${semantic}`;
    let memo = variants.get(key);
    if (memo === undefined) {
      memo = new WeakMap();
      variants.set(key, memo);
    }
    const cached = memo.get(node);
    if (cached !== undefined) return cached;
    const walked = walk(node, mode);
    const contextual = Schema.make<Schema.Codec<unknown>>(walked).annotateKey(
      node.context?.annotations ?? {},
    );
    const result = AST.isOptional(node) ? Schema.optionalKey(contextual).ast : contextual.ast;
    const source = node.encoding === undefined ? node : AST.toEncoded(node);
    recordAuthoringSource(walked, source);
    recordAuthoringSource(result, source);
    memo.set(node, result);
    return result;
  };
  const member = (node: AST.AST, mode: ValueMode, partialKey = true): AST.AST => {
    const derived = derive(node, isInertLandofileValue(node) ? "inert" : childMode(mode));
    if (!options.directives) {
      if (!options.partial) return derived;
      const partial = Schema.optionalKey(Schema.make<Schema.Codec<unknown>>(derived)).ast;
      recordAuthoringSource(partial, authoringSource(derived) ?? node);
      return partial;
    }
    const schema = directiveMember(
      Schema.make<Schema.Codec<unknown>>(derived),
      options.nativeDirectives === true,
    );
    return (partialKey && options.partial) || AST.isOptional(derived)
      ? Schema.optionalKey(schema).ast
      : schema.ast;
  };
  const slot = (kind: AuthoringExpressionExpectedType, admitSecrets?: SecretAdmission): AST.AST => {
    const ast = options.slotFor(kind, admitSecrets);
    recordExpressionSlot(ast);
    return ast;
  };
  let unknownValue: AST.AST | undefined;
  const authoringUnknown = (mode: ValueMode): AST.AST => {
    if (mode === "inert") return Schema.Unknown.ast;
    if (unknownValue !== undefined) return unknownValue;
    const identifier = `LandofileExtensionValue${options.partial ? "AuthoringFragment" : "Authoring"}`;
    const suspended: AST.AST = new AST.Suspend(() => body, {
      identifier,
      title: "Landofile extension value",
      description:
        "Arbitrary YAML or JSON extension value whose string leaves follow Landofile authoring expression rules.",
      [SchemaExtensionValueAnnotationId]: true,
    });
    const stringLeaf = derive(Schema.String.ast, "expression");
    // In fragment wire mode `directiveMember` decodes wire envelopes into native directives before
    // checking this value tree; in native fragment mode directives arrive directly as branded values.
    const nestedValue = options.directives
      ? directiveMember(Schema.make<Schema.Codec<unknown>>(suspended), true).ast
      : suspended;
    const arrayMember = new AST.Arrays(false, [], [nestedValue]);
    const objectMember = new AST.Objects([], [new AST.IndexSignature(Schema.String.ast, nestedValue)]);
    const body = union([
      Schema.Null.ast,
      Schema.Boolean.ast,
      Schema.Number.ast,
      stringLeaf,
      arrayMember,
      objectMember,
    ]);
    unknownValue = suspended;
    return suspended;
  };
  const walk = (node: AST.AST, mode: ValueMode): AST.AST => {
    if (node.encoding !== undefined) {
      const authored = derive(Arr.lastNonEmpty(node.encoding).to, mode);
      if (!semantic) return authored;
      // check() copies the AST, keeping the site's ownership separate from the memoized authored node.
      return Schema.make<Schema.Codec<unknown>>(
        AST.isSuspend(authored) ? new AST.Union([authored]) : authored,
      ).check(
        site(
          node,
          {
            identifier: AST.resolveIdentifier(authored),
            title: AST.resolveTitle(authored),
            description: AST.resolveDescription(authored),
          },
          mode,
        ),
      ).ast;
    }
    const kind = leafKind(node);
    if (kind) {
      if (mode === "inert") return node;
      if (kind !== "string") return mode === "expression" ? union([node, slot(kind)]) : node;
      const referenceSite = getSecretReferenceSite(node);
      const admission =
        referenceSite === undefined ? undefined : referenceSite === "grant" ? "whole" : "anywhere";
      const plainText = Schema.makeFilter(isPlainAuthoringString, {
        identifier: AST.resolveIdentifier(node),
        title: AST.resolveTitle(node),
        description: AST.resolveDescription(node),
        message: "Expected plain authoring text",
        // A literal's own spelling already excludes a braced shell parameter or secret reference.
        ...(node._tag === "Literal"
          ? {}
          : {
              toJsonSchema: () => ({
                pattern: (admission === "anywhere" ? secretShellFreeTextPattern : shellFreeTextPattern)
                  .source,
              }),
            }),
      });
      // The authoring forms drop or cover a leaf's own checks, so a mark that sits on one moves to the text itself.
      const text =
        AST.isString(node) && node.checks !== undefined
          ? new AST.String(
              { ...node.annotations, ...redactionMarks(node) },
              node.checks,
              node.encoding,
              node.context,
            )
          : node;
      const leaf = Schema.make<Schema.Codec<string>>(text).check(plainText).ast;
      if (mode === "plain") return leaf;
      recordPlainTextAlternative(plainText);
      return union([leaf, slot(kind, admission)]);
    }
    switch (node._tag) {
      case "Declaration": {
        if (node.annotations?.["lando/map-input"] !== true) return node;
        const project = node.annotations.toCodecJson;
        const projection: unknown = typeof project === "function" ? project(node.typeParameters) : undefined;
        if (!(projection instanceof AST.Link)) return node;
        const derived = derive(projection.to, mode);
        // The projection's last check owns its resolved annotations; keep the field's own description.
        const description = AST.resolveDescription(node);
        return description === undefined || AST.resolveDescription(derived) !== undefined
          ? derived
          : Schema.make<Schema.Codec<unknown>>(derived).annotate({ description }).ast;
      }
      case "Objects": {
        const annotations = authoringAnnotations(node, options.partial);
        const object = new AST.Objects(
          node.propertySignatures.map((property) => {
            // Native fragment fields are optional. Derive their value parsers only for present keys.
            const type =
              options.nativeDirectives && options.partial
                ? Schema.optionalKey(
                    Schema.suspend(() => Schema.make<Schema.Codec<unknown>>(member(property.type, mode))),
                  ).ast
                : member(property.type, mode);
            return new AST.PropertySignature(property.name, type);
          }),
          node.indexSignatures.map(
            (index) =>
              new AST.IndexSignature(
                index.parameter,
                options.directives ? member(index.type, mode, false) : derive(index.type, childMode(mode)),
              ),
          ),
          annotations,
          semantic && node.checks ? [site(node, undefined, mode)] : undefined,
          undefined,
          node.context,
        );
        const container = authoringJsonContainer(node, object) ?? object;
        recordAuthoringSource(object, node);
        recordAuthoringSource(container, node);
        return mode === "expression" ? union([container, slot("object")]) : container;
      }
      case "Arrays": {
        const tuple = new AST.Arrays(
          node.isMutable,
          node.elements.map((element) => derive(element, childMode(mode))),
          node.rest.map((rest) => derive(rest, childMode(mode))),
          node.annotations,
          semantic && node.checks ? [site(node, undefined, mode)] : undefined,
          undefined,
          node.context,
        );
        const container = authoringJsonContainer(node, tuple) ?? tuple;
        recordAuthoringSource(tuple, node);
        recordAuthoringSource(container, node);
        return mode === "expression" ? union([container, slot("array")]) : container;
      }
      case "Union":
        return union(
          node.types.map((member) => derive(member, mode)),
          authoringAnnotations(node, options.partial),
        );
      case "Suspend":
        return new AST.Suspend(
          () => derive(node.thunk(), mode),
          node.annotations,
          undefined,
          undefined,
          node.context,
        );
      case "Unknown":
        return authoringUnknown(mode);
      default:
        return node;
    }
  };
  return derive(ast, rootMode);
};
