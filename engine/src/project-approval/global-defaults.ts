import { type AuthoredOrigin, provenanceOf } from "@lando/landofile/provenance";
import { isErrnoCode } from "@lando/sdk/errors";
import { type ValueOrigins, valueOriginAt } from "@lando/sdk/landofile";
import { type LoadScopedLandofile, type ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { renderGlobalDist } from "../global-app/dist-content.ts";
import { type RootPin, missingProjectApproval, pinProjectApprovalRoot } from "./authorize.ts";

interface GeneratedGlobalDefaults {
  readonly file: string;
  readonly services: Readonly<Record<string, ServiceConfig>>;
}

const globalInputs = new WeakMap<
  LoadScopedLandofile,
  { readonly pin: RootPin; readonly defaults: GeneratedGlobalDefaults | undefined }
>();

export const pinManagedGlobalRoot = (root: string, allowMissing = false) =>
  Effect.tryPromise({
    try: () =>
      pinProjectApprovalRoot(root).catch((error: unknown) => {
        if (allowMissing && isErrnoCode(error, "ENOENT")) return undefined;
        throw error;
      }),
    catch: () => missingProjectApproval(root, [{ kind: "project-root", file: root, path: [] }]),
  });

export const managedGlobalRootPin = (landofile: LoadScopedLandofile) => globalInputs.get(landofile)?.pin;

/** Trust defaults emitted by the installed catalog only when the acquired dist bytes match. */
export const rememberGeneratedGlobalDefaults = (
  landofile: LoadScopedLandofile,
  file: string,
  services: Readonly<Record<string, ServiceConfig>>,
  pin: RootPin,
): void => {
  const content = renderGlobalDist(services);
  const materialized = provenanceOf(landofile)?.documents.some(
    (document) =>
      document.file === file &&
      document.layer === "dist" &&
      document.content.replaceAll("\r\n", "\n") === content,
  );
  globalInputs.set(landofile, {
    pin,
    defaults: materialized === true ? { file, services: structuredClone(services) } : undefined,
  });
};

export const retainGeneratedGlobalDefaults = (
  from: LoadScopedLandofile,
  into: LoadScopedLandofile,
): LoadScopedLandofile => {
  const inputs = globalInputs.get(from);
  if (inputs !== undefined) globalInputs.set(into, inputs);
  return into;
};

const fromGeneratedFile = (origin: ValueOrigins<AuthoredOrigin>, file: string): boolean =>
  origin.source.layer === "dist" &&
  origin.source.file === file &&
  [...origin.children.values()].every((child) => fromGeneratedFile(child, file));

export const generatedGlobalService = (landofile: LoadScopedLandofile, name: string) => {
  const defaults = globalInputs.get(landofile)?.defaults;
  const provenance = provenanceOf(landofile);
  if (defaults === undefined || provenance === undefined) return undefined;
  const config = defaults.services[name];
  return config !== undefined &&
    Bun.deepEquals(landofile.document.services?.[ServiceName.make(name)], config, true) &&
    fromGeneratedFile(valueOriginAt(provenance.origins, ["services", name]), defaults.file)
    ? { config, file: defaults.file }
    : undefined;
};
