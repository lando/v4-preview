import { basename } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import type { RemoteTemplate } from "../../../src/cli/templates/files.ts";
import { inspectTemplate } from "../../../src/cli/templates/git-source.ts";
import { planFiles } from "../../../src/cli/templates/plan.ts";
import { resolveTemplatePrompts } from "../../../src/cli/templates/questions.ts";
import { makeInteractionService } from "../../../src/interaction/service.ts";
import { makeTestSecretStore } from "../../../src/testing/secret-store.ts";

/** Admit a Git template checkout the way acquisition does, without a network fetch. */
export const admitRemote = (root: string, subdir?: string) =>
  inspectTemplate(root, subdir).pipe(
    Effect.map(
      (inspected): RemoteTemplate => ({
        kind: "remote",
        provenance: { kind: "git", url: "https://example.test/template.git", commit: "0".repeat(40) },
        ...inspected,
      }),
    ),
  );

/** Resolve a remote template's questions without prompting, then plan its files. */
export const planRemote = (
  template: RemoteTemplate,
  destination: string,
  explicit: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const { id, version } = template.source;
    const resolved = yield* resolveTemplatePrompts(
      template,
      {
        template: { id, version },
        mode: "new",
        instance: basename(destination),
        destination: { name: basename(destination), path: destination },
        host: { os: process.platform, arch: process.arch },
        project: {},
      },
      { explicit, mode: "non-interactive", yes: true, preview: false },
    );
    const plan = yield* planFiles(resolved.root, resolved.children, { projectRoot: destination });
    return { answers: resolved.answers, children: resolved.children, ...plan };
  }).pipe(
    Effect.provideService(InteractionService, makeInteractionService()),
    Effect.provide([makeTestSecretStore().layer, RedactionService.layer]),
    Effect.scoped,
  );
