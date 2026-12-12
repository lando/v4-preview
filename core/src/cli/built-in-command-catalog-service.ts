import { Context, Layer } from "effect";
import type { BuiltInCommandEntry } from "./built-in-command-registry";
import type { LandoCommandSpec } from "./spec/command-spec";

export interface BuiltInCommandCatalogService {
  readonly entries: ReadonlyArray<BuiltInCommandEntry>;
  readonly loadAll: () => Promise<
    ReadonlyArray<{ readonly entry: BuiltInCommandEntry; readonly spec: LandoCommandSpec }>
  >;
}

const makeCatalogService = (entries: ReadonlyArray<BuiltInCommandEntry>): BuiltInCommandCatalogService => ({
  entries,
  loadAll: () => Promise.all(entries.map(async (entry) => ({ entry, spec: await entry.load() }))),
});

export class BuiltInCommandCatalog extends Context.Service<
  BuiltInCommandCatalog,
  BuiltInCommandCatalogService
>()("@lando/core/BuiltInCommandCatalog") {
  static readonly layerWith = (
    entries: ReadonlyArray<BuiltInCommandEntry>,
  ): Layer.Layer<BuiltInCommandCatalog> => Layer.succeed(this, this.of(makeCatalogService(entries)));
}
