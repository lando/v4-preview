import { ConfigExpressionError } from "@lando/sdk/errors";
import {
  type ExpressionContext,
  type ExpressionNode,
  type ExpressionTemplate,
  type PathExpressionNode,
  PathSegment,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  flattenedServicesPath,
  isPublicRouteFact,
  serviceUrlReadPath,
  staticServicePathName,
} from "@lando/sdk/landofile/execution-sites";
import { LandofileSourceValue, type ParsedPendingSite, SecretRef } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { expressionSource, templateSource } from "./expression-source.ts";

const STATIC_SCOPES = new Set([
  "env",
  "app",
  "proxy",
  "recipe",
  "services",
  "secrets",
  "host",
  "global",
  "paths",
]);

const decodeCaptureKey = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.Array(PathSegment)])),
);

export const authoredCapturePath = (path: PathExpressionNode): PathExpressionNode | undefined => {
  const [capture, key, ...tail] = path.segments;
  if (path.head !== "services" || capture?.type !== "prop" || capture.name !== "__invocationCaptures")
    return path;
  if (key?.type !== "key") return undefined;
  const decoded = decodeCaptureKey(key.key);
  if (Result.isFailure(decoded)) return undefined;
  const [head, prefix] = decoded.success;
  return STATIC_SCOPES.has(head) ? { kind: "Path", head, segments: [...prefix, ...tail] } : undefined;
};

/** The service fact a capture holds. The facts of every service have no `service`. */
export const capturedServiceFact = (
  key: string,
): { readonly service: string | undefined; readonly fact: readonly string[] } | undefined => {
  const decoded = decodeCaptureKey(key);
  if (Result.isFailure(decoded)) return undefined;
  const [head, segments] = decoded.success;
  const names = segments.map((segment) => staticServicePathName(segment) ?? "");
  if (head === "service-fact") return { service: undefined, fact: names };
  const [service, ...fact] = names;
  return head === "services" ? { service, fact } : undefined;
};

/** Capture referenced static paths only. Missing values stay absent, including in lazy branches. */
export const captureTemplate = (site: ParsedPendingSite, context: ExpressionContext) => {
  const captures: Record<string, LandofileSourceValue> = {};
  const fail = (): never => {
    throw new ConfigExpressionError({
      message: "Invocation static capture is unbounded or exceeds its budget.",
      path: site.path,
      expression: templateSource(site.template),
      filePath: "file" in site.source ? site.source.file : "<invocation>",
      remediation: "Reference a specific static value and keep captures below 65536 bytes.",
    });
  };
  const segments = (parts: readonly PathSegment[]): readonly PathSegment[] =>
    parts.map((part) => (part.type === "dynamic" ? { ...part, expr: node(part.expr) } : part));
  const readStatic = (value: unknown, parts: readonly PathSegment[]): unknown => {
    let captured = value;
    for (const part of parts) {
      switch (part.type) {
        case "prop":
        case "key": {
          const key = part.type === "prop" ? part.name : part.key;
          captured = isPlainRecord(captured) ? captured[key] : undefined;
          break;
        }
        case "index":
          captured = Array.isArray(captured) ? captured[part.index] : undefined;
          break;
        case "dynamic":
          return fail();
        default:
          return part satisfies never;
      }
    }
    return captured;
  };
  const capturedPath = (key: string, tail: readonly PathSegment[]): ExpressionNode => ({
    kind: "Path",
    head: "services",
    segments: [{ type: "prop", name: "__invocationCaptures" }, { type: "key", key }, ...segments(tail)],
  });
  const node = (value: ExpressionNode): ExpressionNode => {
    // A public route fact comes from the applied routes when the command runs, never from a capture.
    const read = serviceUrlReadPath(value);
    if (read !== undefined)
      return {
        kind: "Path",
        head: "services",
        segments: [
          { type: "key", key: read.service },
          { type: "prop", name: read.fact },
          ...segments(read.rest),
        ],
      };
    const [selector, member, ...rest] = flattenedServicesPath(value) ?? [];
    if (selector?.type === "dynamic" && staticServicePathName(selector) === undefined) {
      const name = staticServicePathName(member);
      if (name === undefined || isPublicRouteFact(name)) return fail();
      // Capture the static suffix, keyed by service, without retaining any service object.
      const end = rest.findIndex((part) => part.type === "dynamic");
      const count = end < 0 ? rest.length : end;
      const suffix: readonly PathSegment[] = [{ type: "key", key: name }, ...rest.slice(0, count)];
      const key = JSON.stringify(["service-fact", suffix]);
      const facts = Object.entries(context.services ?? {}).flatMap(([service, record]) => {
        const fact = readStatic(record, suffix);
        return fact === undefined ? [] : [[service, fact] as const];
      });
      captures[key] = Schema.decodeUnknownSync(LandofileSourceValue)(Object.fromEntries(facts));
      return capturedPath(key, [selector, ...rest.slice(count)]);
    }
    switch (value.kind) {
      case "Literal":
        return value;
      case "Path": {
        if (!STATIC_SCOPES.has(value.head)) return { ...value, segments: segments(value.segments) };
        const prefix = value.segments.findIndex((part) => part.type === "dynamic");
        const count = prefix < 0 ? value.segments.length : prefix;
        if (count === 0) return fail();
        let captured: unknown = Reflect.get(context, value.head);
        if (value.head === "secrets") {
          const first = value.segments[0];
          const name = first?.type === "prop" ? first.name : first?.type === "key" ? first.key : undefined;
          if (name !== undefined)
            captured = {
              ...context.secrets,
              [name]:
                context.secrets?.[name] ??
                Schema.decodeUnknownSync(SecretRef)({ _tag: "SecretRef", reference: name }),
            };
        }
        const path = value.segments.slice(0, count);
        captured = readStatic(captured, path);
        const key = JSON.stringify([value.head, path]);
        if (captured !== undefined) captures[key] = Schema.decodeUnknownSync(LandofileSourceValue)(captured);
        return capturedPath(key, value.segments.slice(count));
      }
      case "Access":
        return { ...value, target: node(value.target), segments: segments(value.segments) };
      case "ArrayLiteral":
        return { ...value, elements: value.elements.map(node) };
      case "ObjectLiteral":
        return { ...value, entries: value.entries.map((entry) => ({ ...entry, value: node(entry.value) })) };
      case "Call":
        return { ...value, args: value.args.map(node) };
      case "Conditional":
        return {
          ...value,
          test: node(value.test),
          consequent: node(value.consequent),
          alternate: node(value.alternate),
        };
      default:
        return value satisfies never;
    }
  };
  const template: ExpressionTemplate = {
    ...site.template,
    segments: site.template.segments.map((segment) => {
      switch (segment.kind) {
        case "InterpolationSegment":
          return { ...segment, expression: node(segment.expression) };
        case "SecretRefSegment":
          return {
            kind: "InterpolationSegment",
            trimLeft: false,
            trimRight: false,
            expression: node({
              kind: "Path",
              head: "secrets",
              segments: [{ type: "prop", name: segment.name }],
            }),
          };
        case "LiteralSegment":
        case "CommentSegment":
        case "ShellParamSegment":
          return segment;
        default:
          return segment satisfies never;
      }
    }),
  };
  if (new TextEncoder().encode(JSON.stringify(captures)).byteLength > 65536) fail();
  return { template, captures };
};

const literalNode = (value: LandofileSourceValue): ExpressionNode => {
  if (value === null || typeof value !== "object") return { kind: "Literal", value };
  if (Array.isArray(value)) return { kind: "ArrayLiteral", elements: value.map(literalNode) };
  return {
    kind: "ObjectLiteral",
    entries: Object.entries(value).map(([key, entry]) => ({ key, value: literalNode(entry) })),
  };
};

/**
 * A template as people read it: every value that `captureTemplate` froze is filled in, except the user's
 * own environment and secrets, and what only a run knows stays an expression. In a `command` a value that
 * is more than one plain word stays quoted, because a shell gets it as data and not as code. The text
 * around the expressions is what runs, so an escaped opener such as `{{{{` is shown without its escape.
 */
export const knownTemplateSource = (
  {
    template,
    captures,
  }: {
    readonly template: ExpressionTemplate;
    readonly captures: Readonly<Record<string, LandofileSourceValue>>;
  },
  command: boolean,
): string => {
  const segments = (parts: readonly PathSegment[]) =>
    parts.map((part) => (part.type === "dynamic" ? { ...part, expr: node(part.expr) } : part));
  const node = (value: ExpressionNode): ExpressionNode => {
    switch (value.kind) {
      case "Literal":
        return value;
      case "Path": {
        const [capture, key, ...tail] = value.segments;
        if (value.head !== "services" || capture?.type !== "prop" || capture.name !== "__invocationCaptures")
          return { ...value, segments: segments(value.segments) };
        const authored = authoredCapturePath(value);
        if (authored?.head === "env" || authored?.head === "secrets") return authored;
        const known = key?.type === "key" ? captures[key.key] : undefined;
        if (known === undefined) return authored ?? value;
        return tail.length === 0
          ? literalNode(known)
          : { kind: "Access", target: literalNode(known), segments: segments(tail) };
      }
      case "Access":
        return { ...value, target: node(value.target), segments: segments(value.segments) };
      case "ArrayLiteral":
        return { ...value, elements: value.elements.map(node) };
      case "ObjectLiteral":
        return { ...value, entries: value.entries.map((entry) => ({ ...entry, value: node(entry.value) })) };
      case "Call":
        return { ...value, args: value.args.map(node) };
      case "Conditional":
        return {
          ...value,
          test: node(value.test),
          consequent: node(value.consequent),
          alternate: node(value.alternate),
        };
      default:
        return value satisfies never;
    }
  };
  let text = "";
  let trimNext = false;
  for (const segment of template.segments) {
    switch (segment.kind) {
      case "LiteralSegment":
        text += trimNext ? segment.text.trimStart() : segment.text;
        break;
      case "CommentSegment":
        // A comment leaves no text, so a trim before it goes on behind it.
        continue;
      case "InterpolationSegment": {
        const expression = node(segment.expression);
        const known = expression.kind === "Literal" ? String(expression.value) : undefined;
        if (segment.trimLeft) text = text.trimEnd();
        const [name, ...rest] = expression.kind === "Path" ? expression.segments : [];
        if (
          expression.kind === "Path" &&
          expression.head === "secrets" &&
          name?.type === "prop" &&
          rest.length === 0
        )
          text += `\${secret:${name.name}}`;
        else if (known !== undefined && (!command || /^[\w./:@%+=,~-]+$/u.test(known))) text += known;
        else text += `{{ ${expressionSource(expression)} }}`;
        break;
      }
      case "SecretRefSegment":
      case "ShellParamSegment":
        text += templateSource({ ...template, segments: [segment] });
        break;
      default:
        return segment satisfies never;
    }
    trimNext = segment.kind === "InterpolationSegment" && segment.trimRight;
  }
  return text;
};
