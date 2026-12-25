import { isAbsolute, join } from "node:path";
import { Schema } from "effect";
import { assertAuthorObservations, canonicalAuthorPath } from "./author-closure-observations.ts";
import {
  AUTHOR_LIMITS,
  type AuthorClosure,
  type AuthorEdge,
  type AuthorReply,
  AuthorRequest,
  DiscoveryRefusal,
  checkAuthorLimit,
  limitRefusal,
} from "./author-closure-protocol.ts";
import { AuthorInputs } from "./author-dependency-inputs.ts";
import { AuthorLayout } from "./author-dependency-layout.ts";
import { admitLookup, moduleScope, prepareLookup } from "./author-dependency-lookup.ts";
import { authorImportViolation, literalRequireCalls } from "./author-import-policy.ts";
import {
  type AuthorImport,
  isAuthorImportTerminal,
  isNativeModule,
  isScriptModule,
  resolveAuthorImport,
  scanAuthorImports,
} from "./author-imports.ts";
import { inPackageScope, isSelfReference, packageImportName } from "./author-package-imports.ts";

type Visit = {
  readonly file: string;
  readonly selected: boolean;
  readonly level: number;
  readonly requiredBy: { readonly importer: string; readonly specifier?: string };
};

const sourceTarget = (importer: string, entry: AuthorImport): string => {
  const by = { importer, specifier: entry.specifier };
  let resolved: string;
  try {
    resolved = resolveAuthorImport(importer, entry);
  } catch {
    throw new DiscoveryRefusal({ ...by, reason: "missing" });
  }
  if (isNativeModule(resolved)) throw new DiscoveryRefusal({ ...by, reason: "native", path: resolved });
  if (!isAbsolute(resolved)) throw new DiscoveryRefusal({ ...by, reason: "layout" });
  return canonicalAuthorPath(resolved);
};

const scan = (visit: Visit, contents: string, scanOnly: boolean): readonly AuthorImport[] => {
  try {
    return scanAuthorImports(visit.file, contents, scanOnly);
  } catch {
    throw new DiscoveryRefusal({ ...visit.requiredBy, reason: "parse", path: visit.file });
  }
};

const discover = (request: AuthorRequest): AuthorClosure => {
  const layout = new AuthorLayout(request.appRoot, request);
  const inputs = new AuthorInputs(layout);
  const terminals = new Set(request.hostSpecifiers);
  const edges: AuthorEdge[] = [];
  const selected = new Set<string>();
  const queue: Visit[] = request.tsLayers.map((relative) => {
    const entry = join(request.appRoot, relative);
    const { physical } = layout.sourcePath(request.appRoot, entry, { importer: entry, selected: true });
    if (isNativeModule(physical))
      throw new DiscoveryRefusal({ reason: "native", path: physical, importer: entry });
    selected.add(physical);
    return { file: physical, selected: physical === entry, level: 1, requiredBy: { importer: entry } };
  });
  const seen = new Set<string>();
  let edgeCount = 0;
  let scriptCount = 0;
  for (const visit of queue) {
    const { file, level, requiredBy } = visit;
    if (seen.has(file)) continue;
    seen.add(file);
    checkAuthorLimit("traversal levels", level, { ...requiredBy, path: file });
    if (!selected.has(file) && !isScriptModule(file)) continue;
    checkAuthorLimit("script visits", ++scriptCount, { ...requiredBy, path: file });
    const by = { importer: file, specifier: requiredBy.specifier ?? file };
    const scopeManifest = moduleScope(layout, file, by);
    inputs.rejectCustomResolution(file);
    const contents = inputs.read(file, requiredBy, visit.selected);
    const literalRequires = selected.has(file) ? literalRequireCalls(contents) : [];
    if (literalRequires[0] !== undefined) {
      throw new DiscoveryRefusal({
        reason: "sandbox",
        importer: file,
        specifier: literalRequires[0],
        rule: "require() is not supported in programmatic Landofiles",
      });
    }
    for (const entry of scan(visit, contents, request.scanOnly === true)) {
      const { specifier, mode } = entry;
      const at = { importer: file, specifier };
      checkAuthorLimit("literal edges", ++edgeCount, at);
      if (selected.has(file)) {
        const rule =
          mode === "require"
            ? "require() is not supported in programmatic Landofiles"
            : authorImportViolation(file, request.appRoot, specifier);
        if (rule !== undefined) throw new DiscoveryRefusal({ ...at, reason: "sandbox", rule });
      }
      if (isAuthorImportTerminal(specifier, terminals)) continue;
      if (/^[a-z][a-z0-9+.-]*:/iu.test(specifier)) {
        throw new DiscoveryRefusal({ ...at, reason: "unsupported", rule: "non-file module protocol" });
      }
      const manifest = scopeManifest === undefined ? undefined : inputs.json(scopeManifest, at);
      const packageImport = specifier.startsWith("#");
      const selfReference = isSelfReference(manifest, specifier);
      const slot = packageImport || selfReference ? undefined : prepareLookup(layout, at);
      const target = sourceTarget(file, entry);
      const edge = { ...at, target, mode };
      const localPackageReference = (packageImport || selfReference) && inPackageScope(scopeManifest, target);
      const packageSlot =
        packageImport && !localPackageReference
          ? prepareLookup(layout, { ...at, specifier: packageImportName(manifest, edge) })
          : slot;
      admitLookup(layout, edge, { slot: packageSlot, localPackageReference });
      if (isNativeModule(target)) throw new DiscoveryRefusal({ ...at, reason: "native", path: target });
      layout.addFile(target, at);
      edges.push(edge);
      queue.push({ file: target, selected: false, level: level + 1, requiredBy: at });
    }
  }
  const observations = [...layout.observations.values()];
  assertAuthorObservations(observations);
  return {
    packages: [...layout.packages].map(([root, aliases]) => ({ root, aliases })),
    files: [...layout.files],
    links: [...layout.links.values()],
    edges,
    observations,
  };
};

const workerReply = async (): Promise<AuthorReply> => {
  try {
    const decoder = new TextDecoder();
    let requestJson = "";
    let bytes = 0;
    for await (const chunk of Bun.stdin.stream()) {
      bytes += chunk.byteLength;
      checkAuthorLimit("protocol bytes", bytes, {});
      requestJson += decoder.decode(chunk, { stream: true });
    }
    const request = Schema.decodeUnknownSync(Schema.fromJsonString(AuthorRequest))(
      requestJson + decoder.decode(),
    );
    if (canonicalAuthorPath(request.appRoot) !== request.appRoot) {
      return { _tag: "refused", failure: { reason: "changed", path: request.appRoot } };
    }
    return { _tag: "resolved", closure: discover(request) };
  } catch (cause) {
    return {
      _tag: "refused",
      failure: cause instanceof DiscoveryRefusal ? cause.failure : { reason: "worker" },
    };
  }
};

const reply = JSON.stringify(await workerReply());
await Bun.write(
  Bun.stdout,
  Buffer.byteLength(reply) <= AUTHOR_LIMITS["protocol bytes"]
    ? reply
    : JSON.stringify({ _tag: "refused", failure: limitRefusal("protocol bytes").failure }),
);
