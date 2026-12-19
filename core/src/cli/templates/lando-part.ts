import { join } from "node:path";
import { prepareLocalInclude } from "@lando/engine/config-write/editor";
import { type ProjectHostItem, inventoryProjectHostAccess } from "@lando/landofile/project-host-inventory";
import { authoredDocumentFrom } from "@lando/landofile/provenance";
import {
  TemplatePolicyError,
  type TemplateScopes,
  evaluate,
  invalidManifest,
} from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import {
  encodeExpressionLiteral,
  expressionScopeRoots,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment, type TemplateSource } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Result, Schema } from "effect";
import { isSafePathSegment } from "../../plugins/authoring-kit/path-segment";
import { type Output, TemplateTargetError, type checkOutput, conflict } from "./files";
import { decodeCandidate, inspectLandoCandidate } from "./lando-candidate";
import { type ResolvedTemplateRecipe, prepareTemplateRecipe } from "./lando-recipe";

type LandoPart = NonNullable<TemplateSource["lando"]>;

// A destination-derived name can contain spaces or dots. Keep it literal in generated YAML.
const literalLandoName = /^[a-zA-Z0-9._ -]+$/u;

export const TEMPLATE_LANDOFILE = ".lando.yml";

const templateScopes = new Set([
  "host",
  "template",
  "destination",
  "instance",
  "mode",
  "project",
  "answers",
  "values",
]);

const resolveFragmentString = Effect.fnUntraced(function* (value: string, scopes: TemplateScopes) {
  if (!value.includes("{{")) return value;
  const parsed = parseLandofileValueEither(value, { filePath: "template.yml" });
  if (Result.isFailure(parsed)) return yield* invalidManifest("A Lando fragment expression is invalid.");
  const roots = [...expressionScopeRoots(parsed.success)];
  if (!roots.some((root) => templateScopes.has(root))) return value;
  if (roots.some((root) => !templateScopes.has(root)) || value.includes("${"))
    return yield* invalidManifest("A Lando fragment expression cannot mix template and Landofile scopes.");
  return encodeLiteralResult(yield* evaluate(value, scopes));
});

function encodeLiteralResult(value: unknown): unknown {
  if (typeof value === "string") return encodeExpressionLiteral(value);
  if (Array.isArray(value)) return value.map(encodeLiteralResult);
  if (isPlainRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [encodeExpressionLiteral(key), encodeLiteralResult(entry)]),
    );
  return value;
}

const renderTemplateFragment = (
  value: unknown,
  scopes: TemplateScopes,
): Effect.Effect<unknown, ReturnType<typeof invalidManifest>> =>
  Effect.suspend(() => {
    if (typeof value === "string") return resolveFragmentString(value, scopes);
    if (Array.isArray(value)) return Effect.forEach(value, (entry) => renderTemplateFragment(entry, scopes));
    if (value === null || typeof value !== "object") return Effect.succeed(value);
    return Effect.gen(function* () {
      const properties = new Map<string, unknown>();
      for (const [key, entry] of Object.entries(value)) {
        const name = yield* resolveFragmentString(key, scopes);
        if (typeof name !== "string" || properties.has(name))
          return yield* invalidManifest("Lando fragment keys must render to distinct strings.");
        properties.set(name, yield* renderTemplateFragment(entry, scopes));
      }
      return Object.fromEntries(properties);
    });
  });

const refuseAuthority = (message: string) =>
  new TemplatePolicyError({
    message,
    remediation: "Remove the host-facing declaration or use a plugin for host work.",
  });

const checkAuthoredAuthority = Effect.fnUntraced(function* (value: Record<string, unknown>, file: string) {
  const defaults = isPlainRecord(value.toolingDefaults) ? value.toolingDefaults : undefined;
  if (isHostTarget(defaults?.service))
    return yield* refuseAuthority("The Lando part cannot give tooling a host execution default.");
  if (
    isPlainRecord(defaults?.vars) &&
    Object.values(defaults.vars).some(
      (variable) =>
        isPlainRecord(variable) &&
        typeof variable.sh === "string" &&
        (variable.service === undefined || isHostTarget(variable.service)),
    )
  )
    return yield* refuseAuthority("Shell variables in tooling defaults need an explicit non-host service.");
  const { items } = inventoryProjectHostAccess({
    identity: "",
    document: authoredDocumentFrom(value, { file, layer: "canonical", path: [] }),
    layers: [],
    scripts: [],
    unavailable: [],
  });
  yield* refuseHostAccess(items);
  if (["includes", "include", "toolingIncludes"].some((key) => Object.hasOwn(value, key)))
    return yield* refuseAuthority(
      "An authored include in the Lando part requires inspection of the included files.",
    );
});

export const describeLandoExposures = (exposures: readonly ProjectHostItem[]) => [
  ...new Set(
    exposures.map(({ kind, path }) => {
      // Named service and sandbox entries are authored keys.
      const authoredKey =
        path[0] === "services" ? 1 : path[0] === "agent" && path[1] === "sandboxes" ? 2 : -1;
      const location = path.map((segment, index) => (index === authoredKey ? "<redacted>" : segment));
      return `${kind}: ${location.join(".")}`;
    }),
  ),
];

const refuseHostAccess = (items: readonly ProjectHostItem[]) =>
  items.some(
    ({ kind }) => kind.endsWith("-command") || kind === "tooling-var" || kind === "unavailable-authority",
  )
    ? refuseAuthority("The Lando part may execute host code.")
    : items.length === 0
      ? Effect.void
      : Effect.fail(
          new TemplatePolicyError({
            message: "The Lando part requires project approval for its host exposure.",
            remediation: "Review the listed declarations before applying the fragment.",
            hostExposures: describeLandoExposures(items),
          }),
        );

const isHostTarget = (value: unknown) =>
  typeof value === "string" && (value === ":host" || value.includes("{{") || value.includes("${"));

export const planLandoPart = Effect.fn("Template.planLando")(function* (input: {
  readonly part: LandoPart;
  readonly recipe: ResolvedTemplateRecipe | undefined;
  readonly scopes: TemplateScopes;
  readonly projectDestination: TemplateScopes["destination"];
  readonly appName: string;
  readonly planned: ReadonlyMap<string, Output>;
  readonly verifyOutput: typeof checkOutput;
}) {
  const { part, scopes, planned, verifyOutput } = input;
  const { instance } = scopes;
  const destination = input.projectDestination;
  if (!literalLandoName.test(input.appName) || input.appName.trim() !== input.appName)
    return yield* new TemplateTargetError({
      message: "Invalid project name for a Lando template.",
      remediation:
        "Pass --name starting with a letter or digit and using only letters, digits, hyphens, or underscores.",
    });
  if (part.fragment !== undefined && (!literalLandoName.test(instance) || !isSafePathSegment(instance)))
    return yield* invalidManifest("The Lando fragment needs an instance name that is a portable file name.");
  const rootPath = TEMPLATE_LANDOFILE;
  const rootFile = join(destination.path, rootPath);
  const outputs = new Map<string, Output>();
  const messages: string[] = [];
  const encode = new TextEncoder();
  const plannedRoot = planned.get(".lando.ts") ?? planned.get(rootPath);
  let initialRoot = plannedRoot;
  if (part.recipe !== undefined) {
    if (plannedRoot !== undefined && plannedRoot.landoOrigin !== "minimal") return yield* conflict(rootPath);
    const compiled = input.recipe;
    if (compiled === undefined) return yield* invalidManifest("Expected a resolved recipe.");
    const prepared = yield* prepareTemplateRecipe({
      compiled,
      options: part.options,
      scopes,
      appRoot: destination.path,
      appName: input.appName,
    });
    const existingRoot = prepared.conflicts[0];
    if (existingRoot !== undefined) return yield* conflict(existingRoot);
    if (!isPlainRecord(prepared.source))
      return yield* invalidManifest("Expected a recipe Landofile mapping.");
    yield* checkAuthoredAuthority(prepared.source, rootFile);
    for (const recipeOutput of prepared.outputs) {
      const { destination: path, content, mode } = recipeOutput;
      if (
        path.toLowerCase() === ".lando.ts" ||
        path
          .toLowerCase()
          .split("/")
          .some((segment, i, segments) => segment === ".lando" && segments[i + 1] === "scripts")
      )
        return yield* refuseAuthority("A recipe cannot publish host scripts in a template run.");
      if (planned.has(path) && (path !== rootPath || plannedRoot?.landoOrigin !== "minimal"))
        return yield* conflict(path);
      if (path !== rootPath) yield* verifyOutput(destination.path, path);
      outputs.set(path, {
        path,
        content,
        mode,
        action: "render",
        ...(path === rootPath ? { landoOrigin: "recipe" as const } : {}),
      });
    }
    initialRoot = outputs.get(rootPath);
    if (initialRoot !== undefined && plannedRoot?.landoOrigin === "minimal") {
      let source = yield* decodeCandidate(initialRoot.content);
      for (const entry of planned.values()) {
        if (entry.landoOrigin !== "fragment") continue;
        const included = yield* prepareLocalInclude({ file: rootFile, source, includePath: entry.path });
        if (included.kind === "inserted") source = included.content;
      }
      initialRoot = { ...initialRoot, content: encode.encode(source) };
      outputs.set(rootPath, initialRoot);
    }
    messages.push(...prepared.messages);
  }
  if (part.fragment === undefined)
    return {
      outputs,
      messages,
      fragment: undefined,
    };
  const fragmentPath = `.lando/${instance}.yml`;
  if (planned.has(fragmentPath) || outputs.has(fragmentPath)) return yield* conflict(fragmentPath);
  yield* verifyOutput(destination.path, fragmentPath);
  const fragment = yield* renderTemplateFragment(part.fragment, scopes);
  if (!isPlainRecord(fragment)) return yield* invalidManifest("Expected a Lando fragment mapping.");
  if (["name", "runtime", "recipe"].some((key) => Object.hasOwn(fragment, key)))
    return yield* invalidManifest("A Lando fragment cannot declare the project's name, runtime, or recipe.");
  const fragmentFile = join(destination.path, fragmentPath);
  yield* checkAuthoredAuthority(fragment, fragmentFile);
  yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(fragment, { onExcessProperty: "error" }).pipe(
    mapFailures(() =>
      invalidManifest("The rendered Lando fragment does not match the Landofile authoring schema."),
    ),
  );
  const rootSource =
    initialRoot === undefined
      ? emitYamlDocument({ name: input.appName, runtime: 4 })
      : initialRoot.path.endsWith(".ts")
        ? ""
        : yield* decodeCandidate(initialRoot.content);
  const edited = yield* prepareLocalInclude({
    file: join(destination.path, initialRoot?.path ?? rootPath),
    source: rootSource,
    includePath: fragmentPath,
  });
  if (edited.kind === "manual")
    return yield* invalidManifest("A Lando fragment requires a plain YAML project Landofile.");
  const fragmentText = emitYamlDocument(fragment);
  const fragmentContent = encode.encode(fragmentText);
  outputs.set(fragmentPath, {
    path: fragmentPath,
    content: fragmentContent,
    action: "render",
    landoOrigin: "fragment",
  });
  if (edited.kind === "inserted") {
    outputs.set(rootPath, {
      ...initialRoot,
      path: rootPath,
      content: encode.encode(edited.content),
      action: "render",
      ...(initialRoot === undefined ? { landoOrigin: "minimal" as const } : {}),
    });
  }
  return {
    outputs,
    messages,
    fragment: {
      path: fragmentPath,
      root: initialRoot?.path ?? rootPath,
      included: true,
    },
  };
});

export const validateFinalLandoOutputs = Effect.fn("Template.validateLandoOutputs")(function* (
  root: string,
  outputs: ReadonlyMap<string, Output>,
  includedPaths: readonly string[],
) {
  const document = yield* inspectLandoCandidate(root, outputs);
  for (const path of includedPaths)
    if (!document.provenance.localIncludePaths.includes(join(root, path)))
      return yield* invalidManifest("The candidate Landofile does not load the new fragment.");

  const inventory = inventoryProjectHostAccess({
    document,
    identity: "",
    layers: [],
    scripts: [],
    unavailable: [],
  });
  yield* refuseHostAccess(inventory.items);
});
