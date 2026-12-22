#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { normalizeHostPlatform } from "@lando/paths";
import { HostArchitecture, HostPlatform } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { redactPublicTranscript } from "../core/src/docs/render/index.ts";
import { PublicTranscript } from "../sdk/src/docs/components/index.ts";
import { GuideId } from "../sdk/src/docs/guide-frontmatter.ts";
import { orphanCaseErrors, readExecutableGuide } from "./guides/cases.ts";
import { discoverGuideMdxFiles, discoverGuideSources } from "./guides/discovery.ts";
import type { GuideHost } from "./guides/disposition.ts";
import type { GuideScenarioAst } from "./guides/model.ts";
import { parseGuideScenarioAst } from "./guides/parser.ts";
import {
  PUBLIC_TRANSCRIPT_REDACTION_ENV,
  buildPublicTranscript,
  publicTranscriptVariantSuffix,
} from "./guides/public-transcript.ts";
import { renderScenarioTest } from "./guides/test-render.ts";
import { variantsOf } from "./guides/variants.ts";

export type * from "./guides/model.ts";
export { publicTranscriptSuffixFromVariantString } from "./guides/public-transcript.ts";
export {
  buildPublicTranscript,
  discoverGuideMdxFiles,
  parseGuideScenarioAst,
  publicTranscriptVariantSuffix,
  renderScenarioTest,
  variantsOf,
};

const REPO_ROOT = resolve(import.meta.dirname, "..");
export const DEFAULT_GENERATED_GUIDE_TEST_ROOT = "test/scenarios/generated/guides";
const PUBLIC_TRANSCRIPT_ROOT = "dist/transcripts/public/guides";
export const resolveGeneratedGuideTestRoot = (
  configured = process.env.LANDO_DEV_GUIDES_GENERATED_ROOT,
  root = REPO_ROOT,
): string => {
  if (configured === undefined) return DEFAULT_GENERATED_GUIDE_TEST_ROOT;
  const cacheRoot = realpathSync(resolve(root, "node_modules/.cache"));
  const target = realpathSync(resolve(configured));
  const relativeTarget = relative(cacheRoot, target);
  if (
    relativeTarget === "" ||
    relativeTarget.startsWith("..") ||
    isAbsolute(relativeTarget) ||
    dirname(relativeTarget) !== "." ||
    !relativeTarget.startsWith("lando-dev-guides-generated-")
  )
    throw new Error(
      "LANDO_DEV_GUIDES_GENERATED_ROOT must name a direct lando-dev-guides-generated-* child of node_modules/.cache.",
    );
  return target;
};
const GENERATED_GUIDE_TEST_ROOT = resolveGeneratedGuideTestRoot();
const isHostPlatform = Schema.is(HostPlatform);
const isHostArchitecture = Schema.is(HostArchitecture);
export const resolveGuideHost = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  hostPlatform: string = process.platform,
  hostArch: string = process.arch,
): GuideHost => {
  const override = env.LANDO_GUIDE_SCENARIO_PLATFORM;
  const [platform, arch = hostArch, ...extra] =
    override === undefined ? [normalizeHostPlatform({ env, platform: hostPlatform })] : override.split("-");
  if (isHostPlatform(platform) && isHostArchitecture(arch) && extra.length === 0) return { platform, arch };
  throw new Error(
    override === undefined
      ? `Guide scenarios need an x64 or arm64 host, not ${arch}. Set LANDO_GUIDE_SCENARIO_PLATFORM to generate for another host, such as linux-x64.`
      : `LANDO_GUIDE_SCENARIO_PLATFORM must be darwin, linux, win32, or wsl, optionally followed by -x64 or -arm64: ${override}`,
  );
};
export interface BuildGuideScenarioOptions {
  readonly onlyGuides?: readonly string[];
}
interface EmitGuideScenarioOptions {
  readonly clearGuideIds?: readonly string[];
}

export const buildGuideScenarioAst = async (
  root = REPO_ROOT,
  options: BuildGuideScenarioOptions = {},
): Promise<ReadonlyArray<GuideScenarioAst>> => {
  const sources = await discoverGuideSources(root);
  const [orphan] = orphanCaseErrors(sources);
  if (orphan) throw orphan;
  const files = sources.filter((path) => path.endsWith(".mdx"));
  const asts = await Promise.all(files.map((path) => readExecutableGuide(root, path)));
  const pathsById = new Map<string, string>();
  for (const guide of asts) {
    const { id } = guide.frontmatter;
    const previous = pathsById.get(id);
    if (previous !== undefined) {
      throw new Error(
        `Guide id "${id}" is used by both ${previous} and ${guide.sourcePath}. Give each guide a distinct id.`,
      );
    }
    pathsById.set(id, guide.sourcePath);
  }
  const only = options.onlyGuides === undefined ? undefined : new Set(options.onlyGuides);
  return asts
    .filter((guide) => only === undefined || only.has(guide.frontmatter.id))
    .sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
};
export const generatedScenarioPath = (
  guideId: string,
  scenarioId: string,
  variant: Parameters<typeof publicTranscriptVariantSuffix>[0],
  outputRoot = DEFAULT_GENERATED_GUIDE_TEST_ROOT,
): string => `${outputRoot}/${guideId}/${scenarioId}${publicTranscriptVariantSuffix(variant)}.test.ts`;

export const publicTranscriptRelativePath = (
  guideId: string,
  scenarioId: string,
  variant: Parameters<typeof publicTranscriptVariantSuffix>[0],
  outputRoot = PUBLIC_TRANSCRIPT_ROOT,
): string => `${outputRoot}/${guideId}/${scenarioId}${publicTranscriptVariantSuffix(variant)}.json`;

export class UnsafeGuideIdError extends Schema.TaggedError<UnsafeGuideIdError>()("UnsafeGuideIdError", {
  message: Schema.String,
  guideId: Schema.String,
  remediation: Schema.String,
}) {}
export class UnsafeGuideClearTargetError extends Schema.TaggedError<UnsafeGuideClearTargetError>()(
  "UnsafeGuideClearTargetError",
  {
    message: Schema.String,
    target: Schema.String,
    root: Schema.String,
    remediation: Schema.String,
  },
) {}
export const decodeGuideIdArg = (value: string): typeof GuideId.Type => {
  const decoded = Schema.decodeUnknownResult(GuideId)(value);
  if (Result.isFailure(decoded))
    throw new UnsafeGuideIdError({
      message: `Invalid guide id: ${value}`,
      guideId: value,
      remediation:
        "Pass --only with a lowercase kebab-case guide id matching the GuideId schema (a-z, 0-9, hyphen).",
    });
  return decoded.success;
};
export const resolveContainedClearTarget = (
  root: string,
  outputRoot: string,
  clearGuideId: string | undefined,
): string => {
  const canonicalOutputRoot = resolve(root, outputRoot);
  if (clearGuideId === undefined || clearGuideId === "") return canonicalOutputRoot;
  const target = resolve(canonicalOutputRoot, decodeGuideIdArg(clearGuideId));
  const rel = relative(canonicalOutputRoot, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    throw new UnsafeGuideClearTargetError({
      message: `Clear target escapes output root: ${target}`,
      target,
      root: canonicalOutputRoot,
      remediation: "Clear targets must resolve strictly under the canonical generated output root.",
    });
  return target;
};
export const emitPublicTranscripts = async (
  asts: ReadonlyArray<GuideScenarioAst>,
  root = REPO_ROOT,
  outputRoot = PUBLIC_TRANSCRIPT_ROOT,
  options: EmitGuideScenarioOptions = {},
): Promise<ReadonlyArray<string>> => {
  const outputs = asts.flatMap((guide) =>
    guide.scenarios.flatMap((scenario) =>
      variantsOf(guide).flatMap((variant) => {
        const transcript = buildPublicTranscript(guide, scenario, variant);
        return transcript === undefined
          ? []
          : [
              {
                path: publicTranscriptRelativePath(guide.frontmatter.id, scenario.id, variant, outputRoot),
                content: `${JSON.stringify(Schema.encodeSync(PublicTranscript)(redactPublicTranscript(transcript, PUBLIC_TRANSCRIPT_REDACTION_ENV)), null, 2)}\n`,
              },
            ];
      }),
    ),
  );
  for (const guideId of options.clearGuideIds ?? [undefined]) {
    await rm(resolveContainedClearTarget(root, outputRoot, guideId), {
      force: true,
      recursive: true,
    });
  }
  for (const output of outputs) {
    await mkdir(dirname(resolve(root, output.path)), { recursive: true });
    await Bun.write(resolve(root, output.path), output.content);
  }
  return outputs.map((output) => output.path).sort((a, b) => a.localeCompare(b));
};
export const emitGuideScenarioTests = async (
  asts: ReadonlyArray<GuideScenarioAst>,
  root = REPO_ROOT,
  outputRoot = GENERATED_GUIDE_TEST_ROOT,
  options: EmitGuideScenarioOptions = {},
): Promise<ReadonlyArray<string>> => {
  const host = resolveGuideHost();
  const outputs = asts.flatMap((guide) =>
    guide.scenarios.flatMap((scenario) =>
      variantsOf(guide).map((variant) => ({
        path: generatedScenarioPath(guide.frontmatter.id, scenario.id, variant, outputRoot),
        content: renderScenarioTest(
          guide,
          scenario,
          variant,
          host,
          relative(resolve(root, outputRoot, guide.frontmatter.id), root).replaceAll("\\", "/"),
        ),
      })),
    ),
  );
  for (const guideId of options.clearGuideIds ?? [undefined]) {
    await rm(resolveContainedClearTarget(root, outputRoot, guideId), {
      force: true,
      recursive: true,
    });
  }
  for (const output of outputs) {
    await mkdir(dirname(resolve(root, output.path)), { recursive: true });
    await Bun.write(resolve(root, output.path), output.content);
  }
  return outputs.map((output) => output.path).sort((a, b) => a.localeCompare(b));
};
export const buildGuideScenarioTests = async (
  root = REPO_ROOT,
  outputRoot = GENERATED_GUIDE_TEST_ROOT,
  options: BuildGuideScenarioOptions = {},
): Promise<ReadonlyArray<string>> =>
  emitGuideScenarioTests(await buildGuideScenarioAst(root, options), root, outputRoot, {
    ...(options.onlyGuides === undefined ? {} : { clearGuideIds: options.onlyGuides }),
  });
export const parseBuildGuideScenarioArgs = (args: ReadonlyArray<string>): BuildGuideScenarioOptions => {
  const only: Array<typeof GuideId.Type> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--only") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--only requires a guide id");
      only.push(decodeGuideIdArg(value));
      index += 1;
    } else if (arg?.startsWith("--only=")) only.push(decodeGuideIdArg(arg.slice("--only=".length)));
    else throw new Error(`Unknown build-guide-scenarios flag: ${arg}`);
  }
  return only.length === 0 ? {} : { onlyGuides: only };
};
if (import.meta.main) {
  try {
    const options = parseBuildGuideScenarioArgs(Bun.argv.slice(2));
    const asts = await buildGuideScenarioAst(REPO_ROOT, options);
    const clearOptions = options.onlyGuides === undefined ? {} : { clearGuideIds: options.onlyGuides };
    const written = await emitGuideScenarioTests(asts, REPO_ROOT, GENERATED_GUIDE_TEST_ROOT, clearOptions);
    await emitPublicTranscripts(asts, REPO_ROOT, PUBLIC_TRANSCRIPT_ROOT, clearOptions);
    process.stdout.write(`${JSON.stringify(written, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify(error, null, 2)}\n`);
    process.exitCode = 1;
  }
}
