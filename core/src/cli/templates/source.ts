import type { GitHostAccessApproval } from "@lando/git/transport";
import { GitTransportError } from "@lando/git/transport-error";
import { parseLocalSourceLocator } from "@lando/scaffold/local-source-locator";
import { mapFailures } from "@lando/sdk/command-result";
import { TemplateSourceError } from "@lando/sdk/errors";
import type { TemplateProvenance } from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { Effect } from "effect";
import { retainedRecipeSourceStore } from "../../recipes/runtime-sources";
import type { TemplateCaller } from "./capabilities";
import { type LoadedTemplate, type RemoteTemplate, loadTemplate } from "./files";
import { acquireGitTemplate, inspectTemplate, templateSourceFailure } from "./git-source";
import {
  cachedReviewedTemplateNames,
  findReviewedTemplate,
  loadReviewedIndex,
  reviewedTemplateNames,
} from "./reviewed-index";
import { suggestTemplates } from "./template-suggestions";

export type TemplateLocation =
  | { readonly kind: "local" | "bundled"; readonly ref: string }
  | { readonly kind: "index"; readonly name: string }
  | { readonly kind: "git"; readonly locator: string };

/** Decide where a template reference points without touching the network. */
export const locateTemplate = Effect.fnUntraced(function* (
  ref: string,
  indexUrl: string | undefined,
): Effect.fn.Return<TemplateLocation, TemplateSourceError, StateStore> {
  const local = parseLocalSourceLocator(ref);
  if (local?.kind === "local") return { kind: "local", ref };
  if (local?.kind === "bare") {
    const { findBundledTemplate } = yield* Effect.promise(() => import("@lando/scaffold/bundled-templates"));
    if (findBundledTemplate(local.name)) return { kind: "bundled", ref };
  }
  if (ref.startsWith("plugin:"))
    return yield* new TemplateSourceError({
      kind: "plugin-template-unavailable",
      message: "Plugin template contributions are unavailable in this release.",
      remediation: "Choose a bundled template or a reviewed Git template.",
    });
  if (ref.startsWith("index:")) {
    const named = parseLocalSourceLocator(ref.slice("index:".length));
    if (named?.kind !== "bare")
      return yield* new TemplateSourceError({
        kind: "index-invalid-name",
        message: "The reviewed index template name is invalid.",
        remediation: "Use index:<name> with lowercase letters, digits and hyphens.",
      });
    return { kind: "index", name: named.name };
  }
  // A single word fits no other locator, whatever its case or script.
  if (/^[\p{L}\p{M}\p{N}_-]+$/u.test(ref))
    return yield* new TemplateSourceError({
      kind: "unknown-template",
      message: `No bundled template is named "${ref}".`,
      remediation: yield* suggestTemplates(ref, yield* cachedReviewedTemplateNames(indexUrl)),
    });
  return { kind: "git", locator: ref };
});

const refuseHostAccess: GitHostAccessApproval = async ({ url }) => {
  throw new GitTransportError({
    kind: "auth",
    source: displaySource(url),
    message: "MCP template acquisition cannot use host Git credentials.",
    remediation: "Use a public HTTPS Git template, a bundled template, or a reviewed index entry.",
  });
};

const acquireIndexTemplate = Effect.fnUntraced(function* (
  session: SourceSession,
  name: string,
  options: { readonly indexUrl: string | undefined; readonly authorizeHostAccess?: GitHostAccessApproval },
) {
  const { index, staleBecause } = yield* loadReviewedIndex(
    options.indexUrl,
    (cached) => cached !== undefined && findReviewedTemplate(cached, name) !== undefined,
  );
  const entry = findReviewedTemplate(index, name);
  if (entry === undefined) {
    if (staleBecause !== undefined)
      return yield* new TemplateSourceError({
        ...staleBecause,
        message: `${staleBecause.message} The last downloaded copy has no template named "${name}".`,
      });
    return yield* new TemplateSourceError({
      kind: "index-missing",
      message: `No reviewed template is named "${name}".`,
      remediation: yield* suggestTemplates(name, reviewedTemplateNames(index)),
    });
  }
  const { locator, runnableDigest } = entry;
  const snapshot = yield* session
    .materializeGit(
      { url: locator.url, commit: locator.commit },
      {
        repair: true,
        ...(options.authorizeHostAccess === undefined
          ? {}
          : { authorizeHostAccess: options.authorizeHostAccess }),
      },
    )
    .pipe(mapFailures(templateSourceFailure));
  const inspected = yield* inspectTemplate(snapshot.root, locator.subdir);
  if (snapshot.pin.commit !== locator.commit || inspected.runnableDigest !== runnableDigest)
    return yield* new TemplateSourceError({
      kind: "index-mismatch",
      message: "The acquired template does not match its reviewed pin and digest.",
      remediation: "Check the index entry and published source.",
    });
  const template: RemoteTemplate = {
    kind: "remote",
    provenance: {
      kind: "index",
      url: locator.url,
      commit: locator.commit,
      ...(locator.subdir === undefined ? {} : { subdir: locator.subdir }),
    },
    ...inspected,
  };
  return template;
});

interface AcquireOptions {
  readonly cwd: string;
  readonly home: string;
  readonly indexUrl: string | undefined;
  readonly caller: TemplateCaller;
}

/** Load a located template. Remote reads stay open for the caller's scope. */
export const acquireTemplate = Effect.fnUntraced(function* (
  location: TemplateLocation,
  { cwd, home, indexUrl, caller }: AcquireOptions,
) {
  switch (location.kind) {
    case "local":
    case "bundled":
      return yield* loadTemplate(location.ref, cwd, home);
    case "git":
    case "index": {
      const { store } = yield* retainedRecipeSourceStore();
      const session = yield* store.session.pipe(mapFailures(templateSourceFailure));
      const authorizeHostAccess = caller === "mcp" ? refuseHostAccess : undefined;
      return location.kind === "git"
        ? yield* acquireGitTemplate(session, location.locator, authorizeHostAccess)
        : yield* acquireIndexTemplate(session, location.name, {
            indexUrl,
            ...(authorizeHostAccess === undefined ? {} : { authorizeHostAccess }),
          });
    }
    default:
      return location satisfies never;
  }
});

export const templateProvenance = (template: LoadedTemplate): TemplateProvenance => {
  switch (template.kind) {
    case "remote":
      return template.provenance;
    case "local":
    case "bundled":
      return { kind: template.kind };
    default:
      return template satisfies never;
  }
};
