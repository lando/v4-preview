#!/usr/bin/env bun
import { resolve } from "node:path";
import { writeFormattedOutput } from "./_codegen-output.ts";
import type { MaintenanceFetch } from "./_maintenance-http.ts";
import { openDockerHubRegistry } from "./docker-hub-registry.ts";
import {
  TOOLBOX_IMAGE_PATH,
  type ToolboxImagePin,
  ToolboxImageUpdateError,
  newestToolboxTag,
  parseToolboxImagePin,
  renderToolboxImagePin,
  toolboxTagPointRelease,
} from "./toolbox-image.ts";

interface UpdateOptions {
  readonly request?: MaintenanceFetch;
  readonly warn?: (message: string) => void;
}

export const refreshToolboxImagePin = async (
  previous: ToolboxImagePin,
  options: UpdateOptions = {},
): Promise<ToolboxImagePin> => {
  const { request, warn = (message) => process.stderr.write(`${message}\n`) } = options;
  const registry = await openDockerHubRegistry(
    { repository: "library/debian", label: "Debian", Error: ToolboxImageUpdateError },
    request,
  );
  const newest = newestToolboxTag(await registry.listTags());
  if (newest === undefined) {
    throw new ToolboxImageUpdateError("No Debian 12.x-slim point-release tag found in the registry listing.");
  }
  const downgrade = toolboxTagPointRelease(newest) < toolboxTagPointRelease(previous.tag);
  const index = await registry.readImageIndex(downgrade ? previous.digest : newest);
  for (const { digest } of index.children) await registry.verifyImageManifest(digest);
  if (downgrade) {
    warn(`Newest Debian point release ${newest} is older than the pinned ${previous.tag}; keeping the pin.`);
    return previous;
  }
  return { tag: newest, digest: index.digest };
};

export const updateToolboxImagePin = async (path: string, options?: UpdateOptions) => {
  const source = await Bun.file(path).text();
  const previous = parseToolboxImagePin(source);
  const candidate = await refreshToolboxImagePin(previous, options);
  const changed = !Bun.deepEquals(previous, candidate);
  if (changed) await writeFormattedOutput(path, renderToolboxImagePin(source, candidate));
  return { changed, candidate };
};

if (import.meta.main) {
  if (process.argv.length > 2) throw new TypeError("Usage: bun run update:toolbox-image");
  const path = resolve(import.meta.dirname, "..", TOOLBOX_IMAGE_PATH);
  const { changed, candidate } = await updateToolboxImagePin(path);
  process.stdout.write(
    changed
      ? `Updated ${TOOLBOX_IMAGE_PATH} to debian:${candidate.tag}@${candidate.digest}.\n`
      : `Verified Toolbox image pin ${candidate.tag}; no changes.\n`,
  );
}
