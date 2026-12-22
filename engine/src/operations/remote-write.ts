import { type SourceDocument, provenanceOf } from "@lando/landofile/provenance";
import { RemoteError } from "@lando/sdk/errors";
import { isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import { type AppRemoteMutationResult, RemoteConfig, formatValidationIssuePath } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { mutateConfig } from "../config-write/mutation.ts";
import { runSetVerb, runUnsetVerb } from "../config-write/verbs.ts";
import { validateLandofileReplacement } from "../services/landofile-live.ts";
import { appConfigDocument, appConfigStore, mutationRoot } from "./app-config-write.ts";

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
  const store = appConfigStore(root, edit.verb);
  const { file } = store;
  const { name, verb } = edit;
  return yield* mutateConfig(store, { verb, dryRun: false }, (attempt) =>
    Effect.gen(function* () {
      const document = appConfigDocument(root, file, attempt, verb);
      // Attribute ownership to the same bytes the editor will replace, including on a retry.
      const loaded = yield* validateLandofileReplacement({
        appRoot: root,
        targetFile: file,
        content: yield* document.readText,
      });
      const sources = provenanceOf(loaded)?.documents ?? [];
      const remotes = remoteMap(sources.find((source) => source.file === file)?.document);
      const own = remotes !== undefined && Object.hasOwn(remotes, name);
      if (!own) {
        const refusal = otherOwner(sources, name, file);
        if (refusal) return yield* refusal;
      }
      const key = formatValidationIssuePath(["remotes", name]);
      const receipt = { app: loaded.document.name ?? "app", remote: name, file };
      switch (edit.verb) {
        case "set":
          yield* runSetVerb({
            ...document,
            key,
            raw: JSON.stringify(edit.config),
            type: "json",
            dryRun: false,
          });
          return { ...receipt, config: edit.config } satisfies AppRemoteMutationResult;
        case "unset": {
          const authored = own ? remotes[name] : undefined;
          const config = Schema.is(RemoteConfig)(authored) ? authored : loaded.document.remotes?.[name];
          if (!own || config === undefined)
            return yield* new RemoteError({
              message: `Remote ${name} is not configured in this Landofile.`,
              remote: name,
              remediation: `Add remote ${name} under remotes: in the Landofile, then retry.`,
            });
          yield* runUnsetVerb({
            ...document,
            key: Object.keys(remotes).length === 1 ? "remotes" : key,
            dryRun: false,
          });
          return { ...receipt, config } satisfies AppRemoteMutationResult;
        }
        default:
          return edit satisfies never;
      }
    }),
  );
});
