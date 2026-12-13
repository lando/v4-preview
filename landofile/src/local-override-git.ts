import { relative, sep } from "node:path";
import { Effect } from "effect";
import {
  type PresentLandofileLayer,
  isLocalOverrideLayer,
  landofileLayerFormsPresent,
  landofileLayerPaths,
} from "./layers.ts";
import type { GitFileState, LandofileRuntimePorts } from "./ports.ts";

const shellPath = (path: string): string =>
  /^[\w./-]+$/u.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;

export const localFileGitWarning = (root: string, file: string, state: GitFileState | undefined) => {
  if (state !== "tracked" && state !== "untracked") return undefined;
  const name = relative(root, file).split(sep).join("/");
  return {
    name,
    reason: state === "tracked" ? "local-file-tracked" : "local-file-not-ignored",
    message:
      state === "tracked"
        ? `Git tracks the local override ${name}.`
        : `Git does not ignore the local override ${name}.`,
    suggestion:
      state === "tracked"
        ? `Run git rm --cached ${shellPath(name)}, then add ${name} to .gitignore.`
        : `Add ${name} to .gitignore so git never commits it.`,
  };
};

// A retained app handle can outlive a layer. Git still lists a tracked file after its removal.
const presentOverrides = Effect.fnUntraced(function* (root: string) {
  const files: PresentLandofileLayer[] = [];
  for (const position of landofileLayerPaths(root).filter(isLocalOverrideLayer)) {
    const [yaml, typescript] = yield* landofileLayerFormsPresent(position);
    if (yaml) files.push({ ...position, filePath: position.yamlPath });
    if (typescript) files.push({ ...position, filePath: position.typescriptPath });
  }
  return files;
});

/** Lint already knows the layers and needs the same Git snapshot for its credential findings. */
export const checkLocalOverrideGit = Effect.fnUntraced(function* (
  root: string,
  gitFileStates: LandofileRuntimePorts["gitFileStates"],
  lint?: { readonly layers: readonly PresentLandofileLayer[]; readonly credentialFiles: ReadonlySet<string> },
) {
  const overrides =
    lint === undefined ? yield* presentOverrides(root) : lint.layers.filter(isLocalOverrideLayer);
  const files = new Set(lint?.credentialFiles);
  for (const { filePath } of overrides) files.add(filePath);
  const states =
    files.size === 0 || gitFileStates === undefined
      ? new Map<string, GitFileState>()
      : yield* gitFileStates(root, [...files]);
  const warnings = overrides.flatMap(({ filePath: file, layer }) => {
    if (lint?.credentialFiles.has(file)) return [];
    const warning = localFileGitWarning(root, file, states.get(file));
    return warning === undefined ? [] : [{ file, layer, ...warning }];
  });
  return { states, warnings };
});
