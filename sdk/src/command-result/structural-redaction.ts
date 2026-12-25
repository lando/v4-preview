/**
 * Structural redaction policy compiled from an Effect Schema AST.
 *
 * Redaction exists to keep user data out of output. A string a schema fixes to
 * a finite literal set (a discriminant, `apiVersion`, a stream name) cannot
 * carry user data, so masking it protects nothing and breaks schema decoding.
 * The same is true of a property name the schema declares. Everything else -
 * free text, template literals, unknown and dynamic keys - stays redacted.
 * A position annotated as holding no credential bytes (a reference descriptor,
 * a declared name/path/id, or a Lando-authored diagnostic field) keeps the
 * ordinary string rules, so registered values and patterns still mask.
 *
 * The policy is conservative: a value is exempt only when EVERY live schema
 * candidate at that position is a finite literal set that accepts it. A union
 * branch is dropped only when the value provably disagrees with it (JSON kind
 * mismatch, a present literal-only property outside its set, a template pattern
 * it cannot match, or a required property it lacks); an unknown, `String`, or
 * opaque declaration candidate keeps the position redacted. A value that
 * disagrees with every branch is partial - a projected result, an event without
 * every field - so the branch set stands and the position stays redacted rather
 * than losing the literals the value still proves. A position with no live
 * candidate redacts everything below it, exactly as schema-free redaction does.
 *
 * Nodes are compiled lazily and memoized: narrowing reuses one discriminated
 * index per candidate set, and child/element nodes are cached by the identity of
 * the narrowed set (plus key or tuple slot), so repeated events through the same
 * schema position reuse compiled work.
 */

import {
  type Redactor,
  type ValueRedactionScope,
  isCountInputName,
  isSecretFieldName,
  redactValueWith,
} from "@lando/sdk/secrets";
import { SchemaAST as AST, type Schema } from "effect";
import { DECLARED_SECRET_NAME, SchemaDeclaresSecretsAnnotationId } from "../schema/declared-names.ts";
import { SchemaNotCredentialAnnotationId } from "../schema/environment-value.ts";
import { SchemaExpressionSlotAnnotationId } from "../schema/expression-slot.ts";
import { isMergeDirectiveMemberAst } from "../schema/landofile-directive.ts";
import { SchemaMaskedSelectionsAnnotationId } from "../schema/masked-value.ts";
import { SchemaUserNamedKeysAnnotationId } from "../schema/user-named-keys.ts";
import {
  type ObjectDiscriminatorIndex,
  type StructuralRedactionSide,
  acceptsKind,
  buildDiscriminatorIndex,
  finiteStringSet,
  normalizeCandidates,
  readProperty,
} from "./structural-redaction-ast.ts";

export type { StructuralRedactionSide } from "./structural-redaction-ast.ts";

/** A schema-backed redaction scope; the narrowest policy is `undefined`. */
export interface StructuralRedactionNode extends ValueRedactionScope {
  readonly child: (key: string, value: object) => StructuralRedactionNode | undefined;
  readonly element: (index: number, length: number) => StructuralRedactionNode | undefined;
  /** True when every live candidate declares `key` as a property signature. */
  readonly keyIsDeclared: (key: string, value: object) => boolean;
  /**
   * True when every live candidate is a record that marks `key` as a name (`userNamedKeys`, `inputNamedKeys`) and
   * accepts a value like `field` there.
   */
  readonly keyIsName: (key: string, value: object, field: unknown) => boolean;
  /** True when some candidate accepts a value of this kind; an expression string proves nothing. */
  readonly accepts: (value: unknown) => boolean;
  /** True when every live candidate that accepts the value's JSON kind holds no credential bytes. */
  readonly holdsNoCredential: (value: unknown) => boolean;
  /** True when every live candidate accepting a number is a number schema or numeric literal. */
  readonly numberIsExempt: (value: number) => boolean;
  /** True when some live candidate accepts free text, so a number here is text written without quotes. */
  readonly takesText: () => boolean;
}

export type StructuralRedactionInput = Schema.Top | AST.AST;

interface ChildEntry {
  readonly declared: boolean;
  readonly child: StructuralRedactionNode | undefined;
}

/**
 * An annotated position carries no credential bytes: a reference, a declared
 * name/path/id, or a Lando-authored diagnostic field. The annotation belongs on
 * each safe field: on a struct, record, or list it proves nothing, because a key
 * the schema does not know can hold the secret.
 *
 * A position marked as a secret's name proves it only for a name the document around it declares.
 */
const isNotCredentialAst = (ast: AST.AST, value: unknown, names: ReadonlySet<unknown>): boolean =>
  !AST.isObjects(ast) &&
  !AST.isArrays(ast) &&
  // Annotating a schema that has checks annotates its last check.
  [ast.annotations, AST.resolve(ast), ast.context?.annotations].some((annotations) => {
    const mark = annotations?.[SchemaNotCredentialAnnotationId];
    return mark === true || (mark === DECLARED_SECRET_NAME && names.has(value));
  });

const NO_NAMES: ReadonlySet<string> = new Set();

/** An own data property of a JSON object, seen through a `LandofileOverride` around it; never runs a getter. */
const readOwn = (value: unknown, key: string): unknown => {
  if (typeof value !== "object" || value === null) return undefined;
  const own: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
  if (typeof own !== "object" || own === null || !Object.hasOwn(own, "_tag")) return own;
  return Object.getOwnPropertyDescriptor(own, "_tag")?.value === "LandofileOverride"
    ? Object.getOwnPropertyDescriptor(own, "value")?.value
    : own;
};

/** The secrets a Landofile and its variants declare. A value that cannot be read declares none. */
const declaredSecrets = (document: object): ReadonlySet<string> => {
  try {
    const variants = readOwn(document, "variants");
    const configs = Array.isArray(variants) ? variants.map((variant) => readOwn(variant, "config")) : [];
    const names = [document, ...configs].flatMap((config) => {
      const secrets = readOwn(config, "secrets");
      return typeof secrets === "object" && secrets !== null && !Array.isArray(secrets)
        ? Object.keys(secrets)
        : [];
    });
    return names.length === 0 ? NO_NAMES : new Set(names);
  } catch {
    return NO_NAMES;
  }
};

/** What the positions above a node settle for everything below it. */
interface NodeContext {
  readonly side: StructuralRedactionSide;
  readonly selectionsMasked: boolean;
  /** Names of the secrets the enclosing document declares. */
  readonly names: ReadonlySet<string>;
}

/** An expression stands in for the value beside it, so on its own it says nothing about the position. */
const isExpressionSlotAst = (ast: AST.AST): boolean =>
  ast.annotations?.[SchemaExpressionSlotAnnotationId] === true;

/** A candidate that accepts anything proves nothing about the position. */
const isOpaqueAst = (ast: AST.AST): boolean => AST.isUnknown(ast) || AST.isAny(ast);

const compiled = new WeakMap<AST.AST, Map<StructuralRedactionSide, StructuralRedactionNode>>();

const indexAccepts = (parameter: unknown, key: string): boolean => {
  if (!AST.isAST(parameter)) return false;
  if (AST.isString(parameter)) return true;
  if (AST.isNumber(parameter)) return /^\d+$/u.test(key);
  if (AST.isUnion(parameter)) {
    for (const member of parameter.types) {
      if (indexAccepts(member, key)) return true;
    }
  }
  return false;
};

const indexTypes = (ast: AST.Objects, key: string): readonly AST.AST[] => {
  const types: AST.AST[] = [];
  for (const signature of ast.indexSignatures) {
    if (indexAccepts(signature.parameter, key)) types.push(signature.type);
  }
  return types;
};

/** Tuple fixed elements, then the spread type, then post-spread trailing elements. */
const arrayElement = (ast: AST.Arrays, index: number, length: number): AST.AST | undefined => {
  const element = ast.elements[index];
  if (element !== undefined) return element;
  const [spread, ...tail] = ast.rest;
  if (spread === undefined) return undefined;
  if (tail.length === 0) return spread;
  const tailStart = Math.max(ast.elements.length, length - tail.length);
  return index >= tailStart ? ast.rest[index - tailStart + 1] : spread;
};

/** A stable, small slot name for a tuple/array position; exact only when shapes overlap. */
const elementSlot = (live: readonly AST.AST[], index: number, length: number): string => {
  const slots: string[] = [];
  for (const candidate of live) {
    if (!AST.isArrays(candidate) || candidate.rest.length > 1) return `${index}/${length}`;
    if (index < candidate.elements.length) slots.push(`f${index}`);
    else if (candidate.rest.length === 1) slots.push("s");
    else return `${index}/${length}`;
  }
  return slots.join("|");
};

const resolveChild = (key: string, live: readonly AST.AST[], context: NodeContext): ChildEntry => {
  if (live.length === 0) return { declared: false, child: undefined };
  const children: AST.AST[] = [];
  let declared = true;
  for (const candidate of live) {
    if (!AST.isObjects(candidate)) return { declared: false, child: undefined };
    const signature = candidate.propertySignatures.find((entry) => entry.name === key);
    if (signature !== undefined) {
      children.push(signature.type);
      continue;
    }
    declared = false;
    // A live member that neither declares nor indexes the key leaves it unconstrained
    // (an excess property), so no other member's literal may exempt it.
    const indexed = indexTypes(candidate, key);
    if (indexed.length === 0) return { declared, child: undefined };
    children.push(...indexed);
  }
  return { declared, child: children.length === 0 ? undefined : makeNode(children, context) };
};

/** The JSON kind a value presents; a value JSON cannot carry has no kind. */
const jsonKind = (value: unknown): string | undefined => {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
      return typeof value;
    case "object":
      return "object";
    default:
      return undefined;
  }
};

/**
 * A struct candidate cannot describe a value that lacks one of its required
 * properties: decoding that value fails. Optional keys, including a key with a
 * decoding default on the side that accepts omitted input, stay livable. A key
 * typed `Never` is the opposite: having it at all fails. An unreadable property
 * counts as present so an exotic value stays conservative.
 */
const describesValue = (candidate: AST.AST, value: object): boolean => {
  if (!AST.isObjects(candidate)) return true;
  for (const signature of candidate.propertySignatures) {
    const forbidden = AST.isNever(signature.type);
    if (AST.isOptional(signature.type) && !forbidden) continue;
    let present: boolean;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, signature.name);
      present = descriptor !== undefined && "value" in descriptor;
      if (forbidden && descriptor?.value === undefined) continue;
    } catch {
      present = true;
    }
    if (present === forbidden) return false;
  }
  return true;
};

const declaresTag = (ast: AST.AST): boolean =>
  AST.isObjects(ast) && ast.propertySignatures.some((signature) => signature.name === "_tag");

/** Any key fits here, so a tag says nothing about it. */
const isOpenRecord = (ast: AST.AST): boolean => !AST.isObjects(ast) || indexTypes(ast, "_tag").length > 0;

/** Compiled documents kept per node: enough for the layers of one app to alternate without compiling again. */
const MAX_DOCUMENTS = 16;

const makeNode = (raw: readonly AST.AST[], inherited: NodeContext): StructuralRedactionNode => {
  const { side, names } = inherited;
  const selectionsMasked =
    inherited.selectionsMasked ||
    raw.every((ast) => ast.annotations?.[SchemaMaskedSelectionsAnnotationId] === true);
  const context: NodeContext = { side, names, selectionsMasked };
  let normalized: readonly AST.AST[] | undefined;
  let objectCandidates: readonly AST.AST[] | undefined;
  let arrayCandidates: readonly AST.AST[] | undefined;
  let strings: ReadonlySet<string> | "opaque" | undefined;
  let objectIndex: ObjectDiscriminatorIndex | undefined;
  let byObject: WeakMap<object, readonly AST.AST[]> | undefined;
  let childNodes: WeakMap<readonly AST.AST[], Map<string, ChildEntry>> | undefined;
  let documents: Map<string, StructuralRedactionNode> | undefined;
  let elementNodes: Map<string, StructuralRedactionNode | undefined> | undefined;

  const candidates = (): readonly AST.AST[] => {
    normalized ??= normalizeCandidates(raw, side, selectionsMasked);
    return normalized;
  };
  const objects = (): readonly AST.AST[] => {
    objectCandidates ??= candidates().filter((candidate) => acceptsKind(candidate, "object"));
    return objectCandidates;
  };
  const arrays = (): readonly AST.AST[] => {
    arrayCandidates ??= candidates().filter((candidate) => acceptsKind(candidate, "array"));
    return arrayCandidates;
  };
  const stringValues = (): ReadonlySet<string> | undefined => {
    if (strings === undefined) {
      const live = candidates().filter((candidate) => acceptsKind(candidate, "string"));
      const values = new Set<string>();
      let opaque = false;
      for (const candidate of live) {
        const set = finiteStringSet(candidate);
        if (set === undefined) {
          opaque = true;
          break;
        }
        for (const entry of set) values.add(entry);
      }
      strings = opaque ? "opaque" : values;
    }
    return strings === "opaque" ? undefined : strings;
  };
  const forObject = (value: object): readonly AST.AST[] => {
    const cached = byObject?.get(value);
    if (cached !== undefined) return cached;
    if (objectIndex === undefined) objectIndex = buildDiscriminatorIndex(objects(), side);
    const selected = objectIndex.select(value);
    // Keep the index's shared cohort array whenever the candidate set is
    // unchanged: downstream child nodes are cached by that array's identity, so
    // a fresh copy per object would recompile every child on every encode.
    let live = selected;
    if (selected.length > 1) {
      const describers = selected.filter((candidate) => describesValue(candidate, value));
      // A value that satisfies no member is partial (a projected result, an
      // event without every field), so keep the discriminator-selected set
      // rather than dropping every candidate and losing the literals it proves.
      if (describers.length > 0 && describers.length < selected.length) live = describers;
      // Encoding escapes a mapping that only looks like a directive, so the record beside it is ruled out.
      const directives = live.filter(isMergeDirectiveMemberAst);
      if (directives.length > 0 && describers.length > 0) live = directives;
      // A tag tells apart the members that declare it from those that do not know the key.
      const tagged = readProperty(value, "_tag").present;
      if (describers.some((candidate) => declaresTag(candidate) === tagged))
        live = live.filter((candidate) => declaresTag(candidate) === tagged || isOpenRecord(candidate));
    }
    if (byObject === undefined) byObject = new WeakMap();
    byObject.set(value, live);
    return live;
  };
  /** The node that knows the names a document declares, or `undefined` when this one already does. */
  const forDocument = (live: readonly AST.AST[], value: object): StructuralRedactionNode | undefined => {
    if (names !== NO_NAMES) return undefined;
    if (!live.some((candidate) => candidate.annotations?.[SchemaDeclaresSecretsAnnotationId] === true))
      return undefined;
    const declared = declaredSecrets(value);
    if (declared === NO_NAMES) return undefined;
    const id = JSON.stringify([...declared].sort());
    documents ??= new Map();
    let node = documents.get(id);
    if (node === undefined) {
      if (documents.size >= MAX_DOCUMENTS) documents.clear();
      node = makeNode(raw, { ...context, names: declared });
      documents.set(id, node);
    }
    return node;
  };
  const childEntry = (key: string, value: object): ChildEntry => {
    const live = forObject(value);
    let perKey = childNodes?.get(live);
    if (perKey === undefined) {
      perKey = new Map();
      if (childNodes === undefined) childNodes = new WeakMap();
      childNodes.set(live, perKey);
    }
    const cached = perKey.get(key);
    if (cached !== undefined) return cached;
    const entry = resolveChild(key, live, context);
    perKey.set(key, entry);
    return entry;
  };

  const numberIsExempt = (value: number): boolean => {
    let proven = false;
    for (const candidate of candidates()) {
      // Where free text is accepted too, the number is that text written without quotes.
      if (acceptsKind(candidate, "string") && finiteStringSet(candidate) === undefined) return false;
      if (AST.isNumber(candidate)) {
        proven = true;
        continue;
      }
      if (AST.isLiteral(candidate)) {
        // A literal accepts only its own value. A matching numeric literal
        // types the position as a number; any other literal cannot accept it.
        if (candidate.literal === value) proven = true;
        continue;
      }
      // Unknown/Any and every other number-accepting declaration stay opaque.
      if (acceptsKind(candidate, "number")) return false;
    }
    return proven;
  };

  /**
   * Every live candidate that accepts this value's JSON kind must be annotated
   * as holding no credential bytes; a position no candidate accepts proves nothing.
   */
  const holdsNoCredential = (value: unknown): boolean => {
    const kind = jsonKind(value);
    if (kind === undefined) return false;
    const live = candidates().filter(
      (candidate) => acceptsKind(candidate, kind) && !isExpressionSlotAst(candidate),
    );
    return live.length > 0 && live.every((candidate) => isNotCredentialAst(candidate, value, names));
  };

  const takesText = (): boolean =>
    candidates().some(
      (candidate) =>
        !isOpaqueAst(candidate) &&
        !isExpressionSlotAst(candidate) &&
        acceptsKind(candidate, "string") &&
        finiteStringSet(candidate) === undefined,
    );

  /**
   * Whether a definition can take this shape. Any object or list can, since its own fields are judged one by one,
   * but a merge directive only if what it carries can. A scalar must be of a kind the schema accepts here.
   */
  const accepts = (value: unknown): boolean => {
    if (value === null) return true;
    if (typeof value === "object") {
      if (Array.isArray(value)) return true;
      const live = forObject(value);
      if (live.length === 0 || !live.every(isMergeDirectiveMemberAst)) return true;
      const payload = Object.getOwnPropertyDescriptor(value, "value");
      return payload === undefined || childEntry("value", value).child?.accepts(payload.value) === true;
    }
    return candidates().some(
      (candidate) =>
        !isOpaqueAst(candidate) &&
        !isExpressionSlotAst(candidate) &&
        (AST.isLiteral(candidate) ? candidate.literal === value : acceptsKind(candidate, typeof value)),
    );
  };

  /** A key the user chose to name something is not a field name, so the secret-name rule does not judge it. */
  const keyIsName = (key: string, value: object, field: unknown): boolean => {
    const live = forObject(value);
    return (
      live.length > 0 &&
      live.every((candidate) => {
        const names = candidate.annotations?.[SchemaUserNamedKeysAnnotationId];
        return names === true || (names === "inputs" && isCountInputName(key));
      }) &&
      childEntry(key, value).child?.accepts(field) === true
    );
  };

  return {
    keyIsName,
    accepts,
    keyIsDeclared: (key, value) => childEntry(key, value).declared,
    child: (key, value) => {
      const document = forDocument(forObject(value), value);
      return document === undefined ? childEntry(key, value).child : document.child(key, value);
    },
    holdsNoCredential,
    numberIsExempt,
    takesText,
    element: (index, length) => {
      const live = arrays();
      if (live.length === 0) return undefined;
      const slot = elementSlot(live, index, length);
      elementNodes ??= new Map();
      if (elementNodes.has(slot)) return elementNodes.get(slot);
      const children: AST.AST[] = [];
      for (const candidate of live) {
        if (!AST.isArrays(candidate)) {
          elementNodes.set(slot, undefined);
          return undefined;
        }
        const element = arrayElement(candidate, index, length);
        if (element === undefined) {
          elementNodes.set(slot, undefined);
          return undefined;
        }
        children.push(element);
      }
      const node = makeNode(children, context);
      elementNodes.set(slot, node);
      return node;
    },
    stringIsExempt: (value) => stringValues()?.has(value) === true,
  };
};

/**
 * Compile a schema into a memoized structural redaction policy. Compilation is
 * lazy and walks the AST alongside a value, so recursive schemas terminate on
 * their (finite) runtime data instead of expanding up front.
 */
export const structuralRedaction = (
  input: StructuralRedactionInput,
  side: StructuralRedactionSide = "encoded",
): StructuralRedactionNode => {
  const ast: AST.AST = AST.isAST(input) ? input : input.ast;
  let bySide = compiled.get(ast);
  if (bySide === undefined) {
    bySide = new Map();
    compiled.set(ast, bySide);
  }
  const cached = bySide.get(side);
  if (cached !== undefined) return cached;
  const node = makeNode([ast], { side, selectionsMasked: false, names: NO_NAMES });
  bySide.set(side, node);
  return node;
};

/**
 * Redact a runtime value with the same structure-preserving, never-throwing
 * guarantees as `Redactor.redactValue`, keeping schema-fixed literals.
 */
export const redactValueWithPolicy = (
  redactor: Pick<Redactor, "redactString">,
  policy: StructuralRedactionNode | undefined,
  value: unknown,
): unknown => redactValueWith(redactor.redactString, isSecretFieldName, value, policy);
