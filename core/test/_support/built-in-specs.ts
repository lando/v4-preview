import { loadAllBuiltInCommandSpecs } from "../../src/cli/built-in-command-registry.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";

/** Every built-in entry paired with its loaded executable spec, in canonical id order. */
export const loadedBuiltIns = await loadAllBuiltInCommandSpecs();

export const builtInSpec = (id: string): LandoCommandSpec => {
  const spec = loadedBuiltIns.find((loaded) => loaded.spec.id === id)?.spec;
  if (spec === undefined) throw new Error(`No built-in command spec ${id}`);
  return spec;
};
