import { join, resolve } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import { mountCandidateFiles, mountedEntry } from "@lando/landofile/candidate-root";
import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import { classify } from "@lando/landofile/include-source";
import {
  decodeLandofileAuthoringLayer,
  emitLandofileYamlEither,
  landofileLayerRank,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import {
  ConfigLintRule,
  type ConfigLintViolation,
  type ConfigTranslateOutput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { publicKey, valueAt } from "./report-lando3-apps-privacy.ts";
import "../core/src/runtime/bundled-plugins.ts";

function missingCandidateFile(issue: ConfigLintViolation, candidate: { root: string; effective: unknown }) {
  // Node inference has no structured omission reason in the lint result.
  if (
    issue.rule === ConfigLintRule.LandofileService &&
    issue.message === "Node inference found neither .nvmrc nor package.json."
  )
    return true;
  if (issue.rule !== ConfigLintRule.LandofileLoad) return false;
  if (issue.reason === "LandofileIncludeError") {
    const entry = valueAt(candidate.effective, issue.path);
    const source = typeof entry === "string" ? entry : valueAt(entry, ["source"]);
    return (
      typeof source === "string" &&
      classify(source) === "local" &&
      mountedEntry(resolve(candidate.root, source))?.kind === "missing"
    );
  }
  // Candidate lint flattens the nested load() ENOENT into a parse error.
  return issue.reason === "LandofileParseError" && issue.message.startsWith("Landofile load could not read ");
}

export async function lintConverted(outputs: readonly ConfigTranslateOutput[]) {
  const run = Effect.scoped(
    Effect.gen(function* () {
      // Candidate lint accepts one canonical document. Replay the native
      // layer merge first so planning sees the converted effective config.
      let effective: Record<string, unknown> = {};
      for (const output of outputs.toSorted(
        (a, b) => landofileLayerRank(a.targetLayer) - landofileLayerRank(b.targetLayer),
      )) {
        const decoded = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(output.fragment);
        const native = yield* Schema.encodeEffect(LandofileAuthoringFragmentNative)(decoded);
        const layer = yield* decodeLandofileAuthoringLayer(output.targetLayer, native, effective);
        effective = mergeLandofiles([effective, layer]);
      }
      const content = yield* Effect.fromResult(emitLandofileYamlEither(effective));
      // The scoped mount has a fresh OS temp path and no disk backing. Even
      // on interruption there is no private content on disk to clean up.
      const root = yield* mountCandidateFiles(new Map([[LANDOFILE_NAME, new TextEncoder().encode(content)]]));
      const result = yield* appConfigLint({
        candidate: {
          landofile: { appRoot: root, targetFile: join(root, LANDOFILE_NAME), content },
          destination: root,
          dataName: typeof effective.name === "string" ? effective.name : "app",
        },
      });
      const skipped = (result.skipped ?? []).map(({ stage, reason }) => `${stage}/${reason}`);
      const findings = [];
      const invalid = [];
      for (const issue of result.violations) {
        if (missingCandidateFile(issue, { root, effective })) {
          skipped.push(`candidate-file: ${publicKey(issue.path, "lint")}`);
          continue;
        }
        const group = `${issue.severity}: ${issue.rule} (${publicKey(issue.path, "lint")})`;
        findings.push({ group, message: issue.message });
        if (issue.severity === "error") invalid.push(group);
      }
      const status = invalid.length ? "invalid" : skipped.length ? "incomplete" : "valid";
      return { status, findings, invalid, skipped } as const;
    }),
  ).pipe(Effect.provide(pluginRegistryLayer({ user: false, app: false })));
  try {
    const result = await Effect.runPromise(run.pipe(Effect.result));
    if (Result.isSuccess(result)) return result.success;
    return failed(result.failure._tag, result.failure.message);
  } catch {
    return failed("lint-defect", "");
  }
}

const failed = (group: string, message: string) =>
  ({ status: "failed", findings: [{ group, message }], invalid: [], skipped: [] }) as const;
