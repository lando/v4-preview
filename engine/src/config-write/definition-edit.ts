import { isPlainRecord, landofileValueHooks } from "@lando/sdk/landofile";
import type { ValidationIssuePath } from "@lando/sdk/schema";
import {
  LANDOFILE_YAML_POLICY,
  type YamlDocument,
  type YamlMapping,
  type YamlNode,
  YamlReadError,
  type YamlReadPolicy,
  readYamlDocument,
  yamlChild,
  yamlDocumentValue,
} from "@lando/sdk/yaml";
import { Result } from "effect";
import { setAtPath } from "./dot-path";
import { documentTooLarge, unsupported } from "./unsupported-edit";
import { fragment } from "./yaml-fragment";
import { authoredTreesEqual } from "./yaml-verify";

/** Copy the authored spine, rebinding every copied definition. Merge precedence, aliases and
 * tag semantics are exclusively the projector's; the byte splicer never supplies this tree. */
export const projectDefinitionEdit = (
  doc: YamlDocument,
  policy: YamlReadPolicy,
  edit: { readonly path: ValidationIssuePath; readonly operation: "set" | "unset"; readonly value?: unknown },
) => {
  const spine: YamlNode[] = [doc.root];
  let node: YamlNode = doc.root;
  for (const segment of edit.path) {
    const child = yamlChild(node, segment);
    if (!child) break;
    node = child.value;
    spine.push(node);
  }
  if (
    !spine.some((part) => part.anchor) ||
    spine.some((part) => part.kind === "alias" || part.kind === "tagged")
  )
    return Result.succeed(undefined);
  const refuse = (message: string) => unsupported("unrepresentable-value", message, edit.path);
  const anchors = new Map(doc.anchors);
  const hooks = policy === LANDOFILE_YAML_POLICY ? landofileValueHooks : undefined;
  const bind = (old: YamlNode | undefined, next: YamlNode): YamlNode => {
    if (!old?.anchor) return next;
    const updated = { ...next, start: old.start, anchor: old.anchor };
    anchors.set(old.anchor.name, updated);
    return updated;
  };
  let replacement: YamlNode | undefined;
  const last = Math.min(spine.length - 1, edit.path.length - 1);
  try {
    if (edit.operation === "set") {
      const value = setAtPath(undefined, edit.path.slice(last + 1), edit.value);
      const emitted = fragment("value", value, 0, "\n");
      if (Result.isFailure(emitted)) return refuse(emitted.failure);
      const payload = readYamlDocument(emitted.success, policy);
      const child = yamlChild(payload.root, "value");
      if (!child || !authoredTreesEqual(yamlDocumentValue(payload, hooks).value, value))
        return refuse("The replacement cannot be represented without changing its value.");
      replacement = bind(spine[last + 1], child.value);
    }
    const updateMap = (map: YamlMapping, key: string, value: YamlNode | undefined): YamlMapping => {
      const old = yamlChild(map, key);
      const entries = map.entries.flatMap((entry) =>
        entry !== old ? [entry] : value ? [{ ...entry, value }] : [],
      );
      if (!old && value) entries.push({ key, keySpan: map, colon: map.start, merge: false, value });
      return { ...map, entries };
    };
    for (let i = last; i >= 0; i--) {
      const parent = spine[i];
      const key = edit.path[i];
      if (parent?.kind === "mapping" && typeof key === "string") {
        const next = updateMap(parent, key, replacement);
        if (i === 0) return Result.succeed(yamlDocumentValue({ ...doc, root: next, anchors }, hooks));
        replacement = bind(parent, next);
      } else if (parent?.kind === "sequence" && typeof key === "number") {
        // Markers/offsets on new items are immaterial to projection. Never pass these nodes to a splicer.
        if (parent.style === "block") {
          const items = [...parent.items];
          items.splice(
            key,
            1,
            ...(replacement ? [{ marker: items[key]?.marker ?? parent, value: replacement }] : []),
          );
          replacement = bind(parent, { ...parent, items });
        } else {
          const items = [...parent.items];
          items.splice(key, 1, ...(replacement ? [{ value: replacement }] : []));
          replacement = bind(parent, { ...parent, items });
        }
      } else return Result.succeed(undefined); // the locator diagnoses a scalar or tagged parent
    }
  } catch (error) {
    if (!(error instanceof YamlReadError)) throw error;
    if (error.problem.code === "size") return Result.fail(documentTooLarge(error.problem.limit));
    return refuse("The edit would invalidate a YAML reference or exceed the document's projection limits.");
  }
  return Result.succeed(undefined);
};

/** Changed effective locations, not merge entries. A new or removed subtree is one location. */
export const changedLocations = (
  before: unknown,
  after: unknown,
  edited: { readonly before: unknown; readonly after: unknown },
  path: ValidationIssuePath = [],
): ValidationIssuePath[] => {
  if (authoredTreesEqual(before, after)) return [];
  if (path.length && authoredTreesEqual(before, edited.before) && authoredTreesEqual(after, edited.after))
    return [path];
  if (Array.isArray(before) && Array.isArray(after))
    return Array.from({ length: Math.max(before.length, after.length) }, (_, i) =>
      changedLocations(before[i], after[i], edited, [...path, i]),
    ).flat();
  if (
    isPlainRecord(before) &&
    isPlainRecord(after) &&
    !Object.getOwnPropertySymbols(before).length &&
    !Object.getOwnPropertySymbols(after).length
  ) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) =>
      changedLocations(
        Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined,
        edited,
        [...path, key],
      ),
    );
  }
  return [path];
};
