import { isLandofileOverride, isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import { ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { PresentLandofileLayer } from "./layers.ts";
import type { AuthoredDocument, SourceDocument } from "./provenance.ts";
import { detectTemplateDirective } from "./template-render.ts";
import { pathHasPrefix } from "./validation-path.ts";

export interface SurvivingServiceType {
  readonly name: string;
  readonly type: string;
  readonly document: SourceDocument;
}

const unwrap = (value: unknown): unknown => (isLandofileOverride(value) ? value.value : value);
const hasExpression = (value: string): boolean => value.includes("{{") || value.includes("${");

/**
 * A root body follows all of its includes. Walk the actual root slots from
 * highest to lowest, stopping before any unread root or potentially incomplete
 * include tree. The assembled provenance must still point to the authored
 * literal, not merely a matching value supplied by another source.
 *
 * Includes lack ordered failure slots, so stop at any higher include-bearing
 * root. Only explicit, unversioned types can be checked from declarations alone.
 */
export const survivingRootServiceTypes = (
  assembled: AuthoredDocument,
  layers: readonly PresentLandofileLayer[],
): readonly SurvivingServiceType[] => {
  const { value, provenance } = assembled;
  if (typeof value.name !== "string" || !value.name.trim() || hasExpression(value.name)) return [];
  if (!isPlainRecord(value.services)) return [];
  const types: SurvivingServiceType[] = [];
  for (const layer of [...layers].reverse()) {
    const document = provenance.documents.find(
      (source) =>
        source.file === layer.filePath && source.layer === layer.layer && source.include === undefined,
    );
    if (
      document === undefined ||
      document.form !== "yaml" ||
      detectTemplateDirective(document.content) !== undefined
    )
      break;
    const root = document.document;
    if (!isPlainRecord(root)) break;
    const services = unwrap(root.services);
    const hasIncludes = ["include", "includes", "toolingIncludes"].some((key) => Object.hasOwn(root, key));
    if (!isPlainRecord(services)) {
      if (hasIncludes || Object.hasOwn(root, "services")) break;
      continue;
    }
    let uncertain = hasIncludes;
    for (const [name, raw] of Object.entries(services)) {
      const service = unwrap(raw);
      if (hasExpression(name) || !isPlainRecord(service)) {
        uncertain = true;
        continue;
      }
      const type = unwrap(service.type);
      if (typeof type !== "string") continue;
      if (hasExpression(type)) {
        uncertain = true;
        continue;
      }
      // A versioned reference can resolve through an implementation-specific
      // family; don't duplicate the planner's resolution policy.
      if (type.includes(":") || !Schema.is(ServiceName)(name)) continue;
      const effective = value.services[name];
      if (!isPlainRecord(effective) || effective.type !== type) continue;
      const path = ["services", name, "type"];
      const { source, deleted } = valueOriginAt(provenance.origins, path);
      if (
        !deleted &&
        source.file === document.file &&
        source.layer === document.layer &&
        source.path.length === path.length &&
        pathHasPrefix(source.path, path)
      )
        types.push({ name, type, document });
    }
    // Don't certify lower literals through a higher include or dynamic structure.
    if (uncertain) break;
  }
  return types;
};
