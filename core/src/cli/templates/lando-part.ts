import { join } from "node:path";
import { prepareLocalInclude } from "@lando/engine/config-write/editor";
import { reservedAppNameError } from "@lando/landofile/app-resolution";
import type { PresentLandofileLayer } from "@lando/landofile/layers";
import { type TemplateScopes, evaluate, invalidManifest } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import { AppIdReservedError, TemplateTargetError } from "@lando/sdk/errors";
import {
  encodeExpressionLiteral,
  expressionScopeRoots,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { LandofileAuthoringFragment, type TemplateSource } from "@lando/sdk/schema";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Result, Schema } from "effect";
import type { OutputAdmission } from "./already-applied";
import type { ExistingFileReader } from "./existing-file";
import { type Output, TEMPLATE_LANDOFILE, conflict } from "./files";
import { portableTemplateInstancePattern, templateFragmentPath } from "./instance-name";
import {
  type PlannedFragmentInfo,
  checkFragmentAuthority,
  checkRecipeAuthority,
  refuseAuthority,
} from "./lando-authority";
import { decodeCandidate } from "./lando-candidate";
import { type ResolvedTemplateRecipe, prepareTemplateRecipe } from "./lando-recipe";
import { renderTemplateValue } from "./render-value";

type LandoPart = NonNullable<TemplateSource["lando"]>;

// A destination-derived name can contain spaces or dots. Keep it literal in generated YAML.
const literalLandoName = /^[a-zA-Z0-9._ -]+$/u;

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

const checkAppName = (appName: string, mode: "new" | "add") => {
  const reserved = reservedAppNameError(appName);
  if (reserved !== undefined) {
    const { reserved: id, suggested } = reserved;
    const example = ` (such as ${suggested})`;
    return Effect.fail(
      new AppIdReservedError({
        reserved: id,
        suggested,
        remediation:
          mode === "add"
            ? `Rename the project folder${example}, or create a .lando.yml with another name first (for example with \`lando init\`).`
            : `Pass another --name${example}.`,
      }),
    );
  }
  return literalLandoName.test(appName) && appName.trim() === appName
    ? Effect.void
    : Effect.fail(
        new TemplateTargetError({
          message: "Invalid project name for a Lando template.",
          remediation:
            mode === "add"
              ? "Rename the project folder to start with a letter or digit (using only letters, digits, hyphens, or underscores), or create a .lando.yml with a name first (for example with `lando init`)."
              : "Pass --name starting with a letter or digit and using only letters, digits, hyphens, or underscores.",
        }),
      );
};

export const manualIncludeMessage = (rootPath: string, fragmentPath: string, reason?: string): string => {
  const instruction = rootPath.endsWith(".ts")
    ? `Add "${fragmentPath}" to includes in ${rootPath} to load this fragment.`
    : `Add "- ${fragmentPath}" under includes: in ${rootPath} to load this fragment.`;
  return reason === undefined ? instruction : `${instruction} (${reason})`;
};

export const rebuildRootLandoOutput = Effect.fnUntraced(function* (input: {
  readonly projectRoot: string;
  readonly appName: string;
  readonly existingFiles: ExistingFileReader;
  readonly existingLayers: readonly PresentLandofileLayer[];
  readonly currentRootOutput: Output | undefined;
  readonly includedPaths: readonly string[];
}) {
  const { projectRoot, appName, existingFiles, existingLayers, currentRootOutput, includedPaths } = input;
  const encode = new TextEncoder();
  const rootFile = join(projectRoot, TEMPLATE_LANDOFILE);
  if (includedPaths.length === 0) {
    return currentRootOutput?.landoOrigin === "recipe" ? currentRootOutput : undefined;
  }
  const existingRootResult = yield* existingFiles(TEMPLATE_LANDOFILE).pipe(Effect.result);
  if (Result.isSuccess(existingRootResult) && existingRootResult.success !== undefined) {
    const existingRoot = existingRootResult.success;
    let source = yield* decodeCandidate(existingRoot.content);
    let changed = false;
    for (const includePath of includedPaths) {
      const edited = yield* prepareLocalInclude({ file: rootFile, source, includePath });
      if (edited.kind === "inserted") {
        source = edited.content;
        changed = true;
      }
    }
    if (!changed) return undefined;
    return {
      path: TEMPLATE_LANDOFILE,
      content: encode.encode(source),
      action: "merge" as const,
      mode: existingRoot.mode,
      expectedBeforeDigest: existingRoot.digest,
    } satisfies Output;
  }
  return {
    path: TEMPLATE_LANDOFILE,
    content: encode.encode(
      emitYamlDocument({
        ...(existingLayers.length === 0 ? { name: appName, runtime: 4 } : {}),
        includes: [...includedPaths],
      }),
    ),
    action: "render" as const,
    landoOrigin: "minimal" as const,
  } satisfies Output;
});

export const planLandoPart = Effect.fn("Template.planLando")(function* (input: {
  readonly part: LandoPart;
  readonly recipe: ResolvedTemplateRecipe | undefined;
  readonly scopes: TemplateScopes;
  readonly projectRoot: string;
  readonly appName: string;
  readonly planned: ReadonlyMap<string, Output>;
  readonly existingFiles: ExistingFileReader;
  readonly existingLayers: readonly PresentLandofileLayer[];
  readonly admitOutput: OutputAdmission;
  readonly prefix?: string;
  readonly explicitAnswers?: ReadonlySet<string>;
  readonly expressionMappedDependents?: ReadonlySet<string>;
}) {
  const { part, scopes, planned, admitOutput, projectRoot, existingFiles, existingLayers } = input;
  const { instance, mode } = scopes;
  const failConflict = (path: string, fragment?: boolean) =>
    conflict(path, { mode, ...(fragment ? { fragment } : {}) });
  const hasExistingLandofile = existingLayers.length > 0;
  if (mode === "new" || !hasExistingLandofile) {
    yield* checkAppName(input.appName, mode);
  }
  if (part.fragment !== undefined && !portableTemplateInstancePattern.test(instance))
    return yield* invalidManifest("The Lando fragment needs an instance name that is a portable file name.");

  const rootPath = TEMPLATE_LANDOFILE;
  const rootFile = join(projectRoot, rootPath);
  const outputs = new Map<string, Output>();
  const messages: string[] = [];
  const encode = new TextEncoder();

  const plannedRoot = planned.get(".lando.ts") ?? planned.get(rootPath);
  let initialRoot = plannedRoot;

  if (part.recipe !== undefined) {
    if (hasExistingLandofile) {
      messages.push("Skipped the template's recipe because this project already has a Landofile.");
    } else {
      if (plannedRoot !== undefined && plannedRoot.landoOrigin !== "minimal")
        return yield* failConflict(rootPath);
      const compiled = input.recipe;
      if (compiled === undefined) return yield* invalidManifest("Expected a resolved recipe.");
      const prepared = yield* prepareTemplateRecipe({
        compiled,
        options: part.options,
        scopes,
        appRoot: projectRoot,
        appName: input.appName,
        ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
        ...(input.explicitAnswers === undefined ? {} : { explicitAnswers: input.explicitAnswers }),
        ...(input.expressionMappedDependents === undefined
          ? {}
          : { expressionMappedDependents: input.expressionMappedDependents }),
      });
      const existingRoot = prepared.conflicts[0];
      if (existingRoot !== undefined) return yield* failConflict(existingRoot);
      if (!isPlainRecord(prepared.source))
        return yield* invalidManifest("Expected a recipe Landofile mapping.");
      yield* checkRecipeAuthority(projectRoot, prepared.source, rootFile);
      for (const recipeOutput of prepared.outputs) {
        const { destination: path, content, mode: fileMode } = recipeOutput;
        if (
          path.toLowerCase() === ".lando.ts" ||
          path
            .toLowerCase()
            .split("/")
            .some((segment, i, segments) => segment === ".lando" && segments[i + 1] === "scripts")
        )
          return yield* refuseAuthority("A recipe cannot publish host scripts in a template run.");
        if (planned.has(path) && (path !== rootPath || plannedRoot?.landoOrigin !== "minimal"))
          return yield* failConflict(path);
        const occupied = path === rootPath ? undefined : yield* admitOutput(path);
        outputs.set(path, {
          path,
          content,
          mode: fileMode,
          action: "render",
          ...(path === rootPath ? { landoOrigin: "recipe" as const } : {}),
          ...(occupied === undefined ? {} : { occupied }),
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
  }

  if (part.fragment === undefined) {
    return { outputs, messages, fragment: undefined };
  }

  const fragmentPath = templateFragmentPath(instance);
  if (planned.has(fragmentPath) || outputs.has(fragmentPath)) return yield* failConflict(fragmentPath, true);
  const occupied = yield* admitOutput(fragmentPath);

  const fragment = yield* renderTemplateValue(
    part.fragment,
    (text) => resolveFragmentString(text, scopes),
    "Lando fragment",
  );
  if (!isPlainRecord(fragment)) return yield* invalidManifest("Expected a Lando fragment mapping.");
  if (["name", "runtime", "recipe"].some((key) => Object.hasOwn(fragment, key)))
    return yield* invalidManifest("A Lando fragment cannot declare the project's name, runtime, or recipe.");
  const fragmentFile = join(projectRoot, fragmentPath);
  yield* checkFragmentAuthority(projectRoot, fragment, fragmentFile);
  yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(fragment, { onExcessProperty: "error" }).pipe(
    mapFailures(() =>
      invalidManifest("The rendered Lando fragment does not match the Landofile authoring schema."),
    ),
  );

  outputs.set(fragmentPath, {
    path: fragmentPath,
    content: encode.encode(emitYamlDocument(fragment)),
    action: "render",
    landoOrigin: "fragment",
    ...(occupied === undefined ? {} : { occupied }),
  });

  let fragmentRoot = rootPath;
  let included = true;

  if (initialRoot !== undefined) {
    fragmentRoot = initialRoot.path;
    const rootSource = initialRoot.path.endsWith(".ts") ? "" : yield* decodeCandidate(initialRoot.content);
    const edited = yield* prepareLocalInclude({
      file: join(projectRoot, initialRoot.path),
      source: rootSource,
      includePath: fragmentPath,
    });
    if (edited.kind === "manual") {
      included = false;
    } else if (edited.kind === "inserted") {
      outputs.set(rootPath, {
        ...initialRoot,
        path: rootPath,
        content: encode.encode(edited.content),
        action: initialRoot.expectedBeforeDigest === undefined ? "render" : "merge",
      });
    }
  } else if (
    existingLayers.some(
      (layer) => layer.layer === "canonical" && layer.filePath.toLowerCase().endsWith(".ts"),
    )
  ) {
    fragmentRoot = ".lando.ts";
    included = false;
  } else {
    const existingRootResult = yield* existingFiles(rootPath).pipe(Effect.result);
    if (Result.isFailure(existingRootResult)) {
      included = false;
    } else if (existingRootResult.success !== undefined) {
      const existingRootFile = existingRootResult.success;
      const decodedRoot = yield* decodeCandidate(existingRootFile.content).pipe(Effect.result);
      if (Result.isFailure(decodedRoot)) {
        included = false;
      } else {
        const edited = yield* prepareLocalInclude({
          file: rootFile,
          source: decodedRoot.success,
          includePath: fragmentPath,
        });
        if (edited.kind === "manual") {
          included = false;
        } else if (edited.kind === "inserted") {
          outputs.set(rootPath, {
            path: rootPath,
            content: encode.encode(edited.content),
            action: "merge",
            mode: existingRootFile.mode,
            expectedBeforeDigest: existingRootFile.digest,
          });
        }
      }
    } else {
      const built = yield* rebuildRootLandoOutput({
        projectRoot,
        appName: input.appName,
        existingFiles,
        existingLayers,
        currentRootOutput: undefined,
        includedPaths: [fragmentPath],
      });
      if (built !== undefined) outputs.set(rootPath, built);
    }
  }

  if (!included) messages.push(manualIncludeMessage(fragmentRoot, fragmentPath));
  return {
    outputs,
    messages,
    fragment: {
      path: fragmentPath,
      root: fragmentRoot,
      included,
      value: fragment,
    } satisfies PlannedFragmentInfo,
  };
});
