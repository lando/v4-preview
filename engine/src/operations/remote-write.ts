import type { SourceDocument } from "@lando/landofile/provenance";
import { inspectReplacementSources } from "@lando/landofile/service";
import { RemoteError } from "@lando/sdk/errors";
import { isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import { type AppRemoteMutationResult, RemoteConfig, formatValidationIssuePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { appConfigTarget } from "../config-write/app-config-file.ts";
import { mutateConfig } from "../config-write/mutation.ts";
import { runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { mutationRoot } from "./app-config-write.ts";
import { appConfigDocument, appConfigStore } from "./app-config-write-document.ts";

type RemoteEdit = { readonly name: string; readonly cwd?: string } & (
  | { readonly verb: "set"; readonly config: RemoteConfig }
  | { readonly verb: "unset" }
);

const remoteMap = (document: unknown) => {
  if (!isPlainRecord(document)) return undefined;
  const value = isLandofileOverride(document.remotes) ? document.remotes.value : document.remotes;
  return isPlainRecord(value) ? value : undefined;
};

const otherOwner = (documents: readonly SourceDocument[], name: string, file: string) => {
  for (const source of documents) {
    const document = source.document;
    if (!isPlainRecord(document)) continue;
    if (Array.isArray(document.variants)) {
      for (const [index, entry] of document.variants.entries()) {
        if (!isPlainRecord(entry) || !Object.hasOwn(remoteMap(entry.config) ?? {}, name)) continue;
        const selector = formatValidationIssuePath(["variants", index, "config", "remotes", name]);
        return new RemoteError({
          remote: name,
          message: `Remote ${name} is defined in a variant, not under top-level remotes in ${file}.`,
          remediation: `Edit \`${selector}\` directly in ${source.file}.`,
        });
      }
    }
    if (source.file !== file && Object.hasOwn(remoteMap(document) ?? {}, name)) {
      const owner = source.include ? "an include" : `the ${source.layer} layer`;
      return new RemoteError({
        remote: name,
        message: `Remote ${name} comes from ${owner}, not ${file}.`,
        remediation: `Edit \`${formatValidationIssuePath(["remotes", name])}\` in ${source.file}.`,
      });
    }
  }
  return undefined;
};

export const writeRemote = Effect.fnUntraced(function* (edit: RemoteEdit) {
  const root = yield* mutationRoot(edit.cwd);
  const target = appConfigTarget(root);
  const store = appConfigStore(target, edit.verb);
  const { file } = store;
  const { name, verb } = edit;
  return yield* mutateConfig(store, { verb, dryRun: false }, (attempt) =>
    Effect.gen(function* () {
      const document = appConfigDocument(target, attempt, { verb });
      // Attribute ownership to the same bytes the editor will replace, including on a retry.
      const { documents: sources, value } = yield* inspectReplacementSources(
        {
          appRoot: root,
          targetFile: file,
          content: yield* document.readText,
        },
        yield* scopedLandofileRuntimeInputs,
      );
      const canonical = sources.find((source) => source.file === file)?.document;
      if (isPlainRecord(canonical) && isLandofileOverride(canonical.remotes))
        return yield* new RemoteError({
          remote: name,
          message: `Cannot edit ${name} under remotes: !override in ${file}.`,
          remediation: `Edit remotes directly in ${file}. Keep !override on the mapping to hide lower layers.`,
        });
      const remotes = remoteMap(canonical);
      const own = remotes !== undefined && Object.hasOwn(remotes, name);
      if (!own) {
        const refusal = otherOwner(sources, name, file);
        if (refusal) return yield* refusal;
      }
      const key = formatValidationIssuePath(["remotes", name]);
      const options = { ...document, key, dryRun: false };
      const receipt = { app: typeof value.name === "string" ? value.name : "app", remote: name, file };
      switch (edit.verb) {
        case "set":
          yield* runSetVerb({
            ...options,
            raw: JSON.stringify(edit.config),
            type: "json",
          });
          return { ...receipt, config: edit.config } satisfies AppRemoteMutationResult;
        case "unset": {
          const authored = own ? remotes[name] : undefined;
          const config = Schema.is(RemoteConfig)(authored) ? authored : remoteMap(value)?.[name];
          if (!own || !Schema.is(RemoteConfig)(config))
            return yield* new RemoteError({
              message: `Remote ${name} is not configured in this Landofile.`,
              remote: name,
              remediation: `Add remote ${name} under remotes: in the Landofile, then retry.`,
            });
          const result = yield* runUnsetVerb({
            ...options,
            key: Object.keys(remotes).length === 1 ? "remotes" : key,
          });
          if (!result.changed)
            return yield* new RemoteError({
              remote: name,
              message: `Remote ${name} was not removed from ${file}.`,
              remediation: `Edit \`${key}\` directly in ${file}.`,
            });
          return { ...receipt, config } satisfies AppRemoteMutationResult;
        }
        default:
          return edit satisfies never;
      }
    }),
  );
});
