import { displaySource } from "@lando/source-acquisition";
import { Schema } from "effect";
import { DiscoveryRefusal, Refusal } from "./author-closure-protocol.ts";

export class AuthorClosureError extends Schema.TaggedError<AuthorClosureError>()("AuthorClosureError", {
  ...Refusal.fields,
  message: Schema.String,
  remediation: Schema.String,
}) {}

const safe = (value: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these fields are rendered by commands.
  displaySource(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 1024));

export const closureError = (refusal: Refusal): AuthorClosureError => {
  const { path, importer, specifier, rule, ...details } = refusal;
  const fields = {
    ...details,
    ...(path === undefined ? {} : { path: safe(path) }),
    ...(importer === undefined ? {} : { importer: safe(importer) }),
    ...(specifier === undefined ? {} : { specifier: safe(specifier) }),
    ...(rule === undefined ? {} : { rule: safe(rule) }),
  };
  const location = fields.path ?? fields.importer ?? "the source app";
  const dependency = ` '${fields.specifier ?? location}' from '${fields.importer ?? "the Landofile"}'`;
  const fallback = "Use --isolate=cwd to share the source tree instead; writes can affect source files.";
  const install =
    "Make it available in the project's installed package tree or change the import. Lando does not install it.";
  const [message, remediation] = ((): readonly [string, string] => {
    switch (fields.reason) {
      case "excluded":
        return [
          `--exclude=${fields.rule} removes '${location}', required by '${fields.importer}' (import '${fields.specifier}').`,
          "Remove or narrow that exclusion, or change the import, then retry.",
        ];
      case "omitted":
        return [
          `An omitted local layer is required by${dependency}.`,
          "Remove that import or keep local overrides.",
        ];
      case "missing":
        return [`Cannot resolve${dependency} in the source app.`, install];
      case "layout":
        return [
          `Cannot carry${dependency} into the full fork without resolving outside the copy.`,
          `Use a project-local installed package, an app-reachable package link, or a relative helper. ${fallback}`,
        ];
      case "native":
        return [
          `A full fork cannot carry the native addon '${location}'.`,
          `Use a portable JavaScript dependency. ${fallback}`,
        ];
      case "unsupported":
        return [
          `Unsupported author resolution setting '${fields.rule}' at '${location}'.`,
          fields.rule?.startsWith("Bun --install") === true
            ? "Start Bun with its default install mode or --no-install, then retry. A full fork must not install packages."
            : `Use ordinary installed package resolution and project-relative imports without custom conditions or TypeScript aliases. ${fallback}`,
        ];
      case "sandbox":
        return [`Cannot use${dependency}: ${fields.rule}.`, "Remove the disallowed import or call."];
      case "parse":
        return [
          `Cannot scan the author dependency at '${location}'.`,
          "Fix the module or package metadata syntax and retry.",
        ];
      case "changed":
        return [
          `The source or a linked package changed while preparing the scratch copy: '${location}'.`,
          "Finish editing or relinking and retry.",
        ];
      case "limit":
        return [
          `The Landofile dependency copy exceeded ${fields.limit} ${fields.metric} while processing '${location}'.`,
          `Reduce dependencies or use a smaller helper. ${fallback}`,
        ];
      case "worker":
        return [
          "The private Landofile dependency resolver did not complete.",
          `Check that the source app and its installed packages are readable. ${fallback}`,
        ];
      default:
        return fields.reason satisfies never;
    }
  })();
  return new AuthorClosureError({ ...fields, message, remediation });
};

export const discoveryFailure = (cause: unknown): AuthorClosureError =>
  closureError(cause instanceof DiscoveryRefusal ? cause.failure : { reason: "worker" });
