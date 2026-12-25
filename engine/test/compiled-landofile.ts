import { join } from "node:path";
import { type LandofileProvenance, provenanceOf } from "@lando/landofile/provenance";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import { AbsolutePath, type LandofileShape, LoadScopedLandofile } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { planWithCapabilities } from "@lando/sdk/test";
import { type Context, Effect } from "effect";

/** Only for already-decoded literal fixtures; authored expressions use compileTestLandofile. */
export const literalTestLandofile = (
  document: LandofileShape,
  root = process.cwd(),
  provenance?: LandofileProvenance,
  env: Readonly<Record<string, string | undefined>> = {},
) =>
  LoadScopedLandofile.make({
    stage: "load-scoped",
    document: { ...document, name: document.name ?? "app" },
    pendingSites: [],
    context: {
      appRoot: AbsolutePath.make(root),
      env: Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
    },
    ...(provenance === undefined ? {} : { provenance }),
  });

export const compileTestLandofile = (document: unknown, root = process.cwd()) => {
  const file = join(root, ".lando.yml");
  return loadAuthoredDocuments([{ file, value: document }], { appRoot: root, file });
};

export const planTestLandofile = (
  planner: Context.Service.Shape<typeof AppPlanner>,
  document: LandofileShape & { readonly stage?: never },
  capabilities: ProviderCapabilities,
) =>
  compileTestLandofile(document, provenanceOf(document)?.appRoot ?? process.cwd()).pipe(
    Effect.flatMap((compiled) => planWithCapabilities(compiled, capabilities)),
    Effect.provideService(AppPlanner, planner),
  );

export const planLiteralTestLandofile = (
  planner: Context.Service.Shape<typeof AppPlanner>,
  document: LandofileShape & { readonly stage?: never },
  capabilities: ProviderCapabilities,
) =>
  planWithCapabilities(
    literalTestLandofile(document, provenanceOf(document)?.appRoot ?? process.cwd()),
    capabilities,
  ).pipe(Effect.provideService(AppPlanner, planner));
