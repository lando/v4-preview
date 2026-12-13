import { resolve } from "node:path";
import { authoringKitInventory } from "./authoring-kit-components.ts";
import { compiledBinaryBundleConfig } from "./compiled-binary-bundle.ts";
import {
  CompiledBinaryLicenseError,
  contributingInputs,
  discoverBundledPackageRoots,
} from "./compiled-binary-licenses.ts";

const entry = resolve(import.meta.dirname, "../core/bin/lando.ts");

/** Replay one release bundle with the compiler's target pruning. Only notices union targets. */
export const compiledBinaryInventory = async (target: string, version: string) => {
  const output = await Bun.build({
    ...compiledBinaryBundleConfig(target, version, [entry]),
    metafile: true,
  });
  if (!output.success) throw new CompiledBinaryLicenseError(output.logs.map((log) => log.message).join("\n"));
  if (output.metafile === undefined)
    throw new CompiledBinaryLicenseError("Bun did not return a build metafile.");

  const cwd = process.cwd();
  // The archive is opaque to Bun. Walk the packer's file list, including nested vendored packages.
  const { roots, archive } = await authoringKitInventory(target);
  for (const root of await discoverBundledPackageRoots(output.metafile, cwd)) roots.add(root);

  const inputs = contributingInputs(output.metafile).map((path) => resolve(cwd, path));
  return { roots, archive, inputs };
};
