import { BUNDLED_TEMPLATES } from "./generated/bundled-templates.ts";
import type { CompiledTemplateSource } from "./template.ts";

export interface BundledTemplateEntry {
  readonly source: Omit<CompiledTemplateSource, "valueBatches"> & {
    readonly valueBatches: ReadonlyArray<ReadonlyArray<readonly [string, string]>>;
  };
  readonly directories: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]>;
}

const catalog = new Map(BUNDLED_TEMPLATES.map((entry) => [entry.source.id, entry]));

export const listBundledTemplates = () =>
  BUNDLED_TEMPLATES.map(({ source: { id, title, target } }) => ({ id, title, target }));

export const findBundledTemplate = (id: string) => {
  const entry = catalog.get(id);
  if (entry === undefined) return undefined;
  return {
    source: { ...entry.source, valueBatches: entry.source.valueBatches.map((batch) => new Map(batch)) },
    directories: new Map(entry.directories.map(([name, files]) => [name, new Map(files)])),
  };
};
