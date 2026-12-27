import {
  type ExpressionNode,
  containsExpressionOpener,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { BuildBlock } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import type { Lando3ServiceFacts } from "./contract.ts";
import type { V4Wire } from "./lowering-contract.ts";
import { mapping, recipeValue } from "./recipe-layer-choices.ts";

type Selection = {
  readonly definite: ReadonlySet<string>;
  /** Undefined means any supported name is possible. */
  readonly possible: ReadonlySet<string> | undefined;
};

const literals = (names: Iterable<string>): Selection => {
  const chosen = new Set(names);
  return { definite: chosen, possible: chosen };
};
const open: Selection = { definite: new Set(), possible: undefined };

const combine = (entries: Iterable<Selection>): Selection => {
  const definite = new Set<string>();
  let possible: Set<string> | undefined = new Set();
  for (const entry of entries) {
    for (const name of entry.definite) definite.add(name);
    if (entry.possible === undefined) possible = undefined;
    else for (const name of entry.possible) possible?.add(name);
  }
  return { definite, possible };
};

type Shape = "name" | "list";

// Inspect only possible outputs, never the condition or runtime inputs.
const literalAlternatives = (node: ExpressionNode, shape: Shape, budget: number): Selection => {
  if (budget === 0) return open;
  switch (node.kind) {
    case "Literal":
      return shape === "name" && typeof node.value === "string" ? literals([node.value]) : open;
    case "ArrayLiteral":
      return shape === "list"
        ? combine(node.elements.map((element) => literalAlternatives(element, "name", budget - 1)))
        : open;
    case "Conditional": {
      const yes = literalAlternatives(node.consequent, shape, budget - 1);
      const no = literalAlternatives(node.alternate, shape, budget - 1);
      return {
        definite: new Set([...yes.definite].filter((name) => no.definite.has(name))),
        possible: combine([yes, no]).possible,
      };
    }
    case "Access":
    case "Call":
    case "ObjectLiteral":
    case "Path":
      return open;
  }
};

const selection = (value: unknown, shape: Shape, options: V4Wire): Selection => {
  if (shape === "list" && Array.isArray(value))
    return combine(value.map((entry: unknown) => selection(entry, "name", options)));
  if (typeof value !== "string") return open;
  if (!containsExpressionOpener(value)) return shape === "name" ? literals([value]) : open;
  if (value.length > 1024) return open;
  const resolved = recipeValue(value, options);
  if (shape === "name" && typeof resolved === "string") return literals([resolved]);
  if (shape === "list" && Array.isArray(resolved))
    return combine(resolved.map((entry: unknown) => (typeof entry === "string" ? literals([entry]) : open)));
  const parsed = parseLandofileValueEither(value, { filePath: "PHP extension selection" });
  if (parsed._tag === "Failure" || !parsed.success.whole) return open;
  const [part] = parsed.success.segments;
  return part?.kind === "InterpolationSegment" ? literalAlternatives(part.expression, shape, 12) : open;
};

// lando/php@c49fafc687aa28b8c62ab1477ea4bd903ae39a65: Apache and FPM, PHP 8.1–8.6.
export const LEGACY_PHP_EXTENSIONS: readonly string[] = [
  "apcu",
  "bz2",
  "calendar",
  "exif",
  "gettext",
  "imagick",
  "imap",
  "ldap",
  "memcached",
  "oauth",
  "redis",
  "soap",
];

// PHP 8.6 is still part of the comparison cohort but its legacy image omitted IMAP.
export const legacyHad = (version: string, extension: string) => version !== "8.6" || extension !== "imap";

type ExtensionFacts = NonNullable<ReturnType<NonNullable<Lando3ServiceFacts["phpExtensions"]>>>;

const assessExtensionSelection = ({
  raw,
  options,
  version,
  facts,
}: {
  readonly raw: unknown;
  readonly options: V4Wire;
  readonly version: string;
  readonly facts: ExtensionFacts;
}) => {
  const extensions = raw === undefined ? literals([]) : selection(raw, "list", options);
  const notLoaded = LEGACY_PHP_EXTENSIONS.filter((extension) => !facts.loaded.has(extension));
  const candidates = notLoaded.filter(
    (extension) =>
      legacyHad(version, extension) &&
      facts.installable.includes(extension) &&
      !extensions.definite.has(extension),
  );
  return {
    configured: LEGACY_PHP_EXTENSIONS.filter(
      (extension) => facts.installable.includes(extension) && extensions.definite.has(extension),
    ),
    missing: candidates.filter((extension) => extensions.possible?.has(extension) === false),
    uncertain: candidates.filter((extension) => extensions.possible?.has(extension) !== false),
    unavailable: notLoaded.filter((extension) => !facts.installable.includes(extension)),
  };
};

const decodeBuild = Schema.decodeUnknownResult(Schema.UndefinedOr(BuildBlock));

export const assessStockPhp = (
  raw: unknown,
  options: V4Wire,
  phpExtensions: NonNullable<Lando3ServiceFacts["phpExtensions"]>,
) => {
  const service = mapping(raw);
  const type = recipeValue(service.type, options);
  if (typeof type !== "string" || !type.startsWith("php:") || service.from !== undefined) return undefined;
  const image = recipeValue(service.image, options);
  const buildValue = recipeValue(service.build, options);
  if (service.image !== undefined && typeof image !== "string") return undefined;
  if (service.build !== undefined && buildValue === undefined) return undefined;
  const build = decodeBuild(buildValue);
  if (Result.isFailure(build)) return undefined;
  const version = type.slice("php:".length);
  const facts = phpExtensions(version, {
    ...(typeof image === "string" ? { image } : {}),
    ...(build.success === undefined ? {} : { build: build.success }),
  });
  if (facts !== undefined) {
    return { version, ...assessExtensionSelection({ raw: service.extensions, options, version, facts }) };
  }
};
