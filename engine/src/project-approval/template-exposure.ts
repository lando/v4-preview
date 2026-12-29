import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, relative } from "node:path";
import type { PendingApproval } from "@lando/landofile/approval-text";
import { provenanceOf } from "@lando/landofile/provenance";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { LoadScopedLandofile } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  HeldAppLockKeys,
  appMutationLockIdentity,
  canonicalMissingAppRoot,
} from "../operations/app-mutation-lock.ts";
import {
  type TemplateConsentDecision,
  type TemplateConsentScope,
  templateConsentCovers,
} from "../templates/consent-policy.ts";
import { type RootPin, verifyNativeProjectRootPin } from "./authorize.ts";
import {
  collectBindExposures,
  collectConfigurationExposures,
  collectSecretFileExposures,
  exposureGrant,
  exposureItem,
  refused,
} from "./exposure-facts.ts";
import { physicalBind } from "./host-files.ts";
import { collectInputExposures } from "./input-exposure.ts";
import { coveredContentDigest, makeHostApprovalStore } from "./store.ts";

type TemplateFinalFile = {
  readonly path: string;
  readonly digest?: string;
};

interface PreparedTemplateExposure {
  readonly fingerprint: string;
  readonly items: readonly PendingApproval[];
  /** Where each item is. A consent covers these, so they hold no wording and nothing masked. */
  readonly hostExposures: readonly string[];
}

const templateExposureReviews = new WeakMap<
  PreparedTemplateExposure,
  {
    readonly rootPin: RootPin;
    readonly rootIdentity: readonly [string, string, string];
    readonly baseFingerprint: string;
    readonly finalFiles: readonly TemplateFinalFile[];
  }
>();

/** What a template may add to a project. It runs nothing on the host. */
const TEMPLATE_KINDS: ReadonlySet<PendingApproval["kind"]> = new Set([
  "bind-mount",
  "secret-file",
  "env-file",
  "build-context",
  "container-security",
  "agent-forwarding",
]);

const templateProjectRefusal = (root: string) =>
  refused(root, [{ kind: "template-host-exposure", file: join(root, ".lando.yml"), path: [] }]);

const verifyRootPin = async (root: string, pin: RootPin) => {
  const identity = await verifyNativeProjectRootPin(pin);
  if (identity.root !== root) throw new Error("Project root changed");
  return [identity.root, identity.device, identity.inode] as const;
};

const verifyFinalFile = async (root: string, { path, digest }: TemplateFinalFile) => {
  const file = join(root, path);
  if ((await physicalBind(file)) !== file) throw new Error("Final path identity changed");
  const named = await lstat(file, { bigint: true }).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  });
  if (digest === undefined && named === undefined) return;
  if (named?.isFile() !== true || digest === undefined) throw new Error("Final file changed");
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.dev !== named.dev || before.ino !== named.ino)
      throw new Error("Final file identity changed");
    const bytes = await handle.readFile();
    const after = await lstat(file, { bigint: true });
    if (
      !after.isFile() ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.ctimeNs !== before.ctimeNs ||
      sha256Hex(bytes) !== digest ||
      (await physicalBind(file)) !== file
    )
      throw new Error("Final file changed");
  } finally {
    await handle.close();
  }
};

const projectTemplateFacts = Effect.fnUntraced(function* (
  root: string,
  landofile: LoadScopedLandofile,
  finalFiles: readonly TemplateFinalFile[],
) {
  const refusal = templateProjectRefusal(root);
  const provenance = provenanceOf(landofile);
  const canonical = yield* canonicalMissingAppRoot(landofile.context.appRoot).pipe(
    mapFailures(() => refusal),
  );
  if (canonical !== root || provenance === undefined || provenance.documents.length === 0)
    return yield* refusal;
  const final = new Map(finalFiles.map(({ path, digest }) => [path, digest]));
  for (const source of provenance.documents) {
    const path = relative(root, source.file).split("\\").join("/");
    if (source.form !== "yaml" || !isPathWithin(root, source.file) || final.get(path) !== source.digest)
      return yield* refusal;
  }
  const input = { landofile };
  const file = provenance.landofilePath ?? join(root, ".lando.yml");
  const exposure = [
    ...(yield* collectConfigurationExposures(input, file)),
    ...(yield* collectBindExposures(input, [root], file)),
    ...(yield* collectInputExposures(input, [root], file)),
    ...(yield* collectSecretFileExposures(input, [root], file)).exposures,
  ];
  if (exposure.some(({ kind, unresolved }) => unresolved === true || !TEMPLATE_KINDS.has(kind)))
    return yield* refusal;
  return {
    grants: (yield* Effect.forEach(exposure, exposureGrant)).map(({ scope, digest }) => ({
      canonicalRoot: root,
      scope,
      digest,
    })),
    items: exposure.map(exposureItem),
    checks: exposure.flatMap(({ verifyUnchanged }) =>
      verifyUnchanged === undefined ? [] : [verifyUnchanged],
    ),
  };
});

/** Add the project exposure proof to the existing normalized template authority fingerprint. */
export const prepareTemplateProjectExposures = Effect.fnUntraced(function* (input: {
  readonly projectRoot: string;
  readonly projectedLandofile: LoadScopedLandofile;
  readonly rootPin: RootPin;
  readonly actionFingerprint: string;
  readonly expectedFinalFiles: readonly TemplateFinalFile[];
}) {
  const refusal = templateProjectRefusal(input.projectRoot);
  const root = input.projectRoot;
  const rootIdentity = yield* Effect.tryPromise({
    try: () => verifyRootPin(root, input.rootPin),
    catch: () => refusal,
  });
  const finalFiles = input.expectedFinalFiles
    .map(({ path, digest }) => (digest === undefined ? { path } : { path, digest }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (
    input.actionFingerprint === "" ||
    new Set(finalFiles.map(({ path }) => path)).size !== finalFiles.length ||
    finalFiles.some(
      ({ path, digest }) =>
        path === "" ||
        path
          .split("/")
          .some(
            (part) =>
              part === "" || part === "." || part === ".." || part.includes("\\") || part.includes(":"),
          ) ||
        (digest !== undefined && !/^[0-9a-f]{64}$/u.test(digest)),
    )
  )
    return yield* refusal;
  const { grants, items } = yield* projectTemplateFacts(root, input.projectedLandofile, finalFiles);
  const fingerprint = coveredContentDigest("template-exposure", [
    input.actionFingerprint,
    rootIdentity,
    finalFiles,
    grants,
  ]);
  const hostExposures = Object.freeze(
    items.map(({ kind, file, path }) => escapeDiagnosticText(`${kind}: ${file}#${JSON.stringify(path)}`)),
  );
  const review = Object.freeze({ fingerprint, items, hostExposures });
  templateExposureReviews.set(review, {
    rootPin: input.rootPin,
    rootIdentity,
    baseFingerprint: input.actionFingerprint,
    finalFiles,
  });
  return review;
});

/** Enroll only a verified affirmative consent after the final declarative files are published. */
export const enrollTemplateProjectExposures = Effect.fnUntraced(function* (input: {
  readonly review: PreparedTemplateExposure;
  readonly consent: TemplateConsentDecision;
  readonly scope: TemplateConsentScope;
  readonly committedLandofile: LoadScopedLandofile;
}) {
  const pending = templateExposureReviews.get(input.review);
  const root = input.scope.target.canonicalDestination;
  const refusal = templateProjectRefusal(root);
  if (
    pending === undefined ||
    pending.rootIdentity[0] !== root ||
    input.scope.authority.kind !== "resolved" ||
    input.scope.authority.fingerprint !== input.review.fingerprint ||
    input.review.hostExposures.length === 0 ||
    !Bun.deepEquals(input.review.hostExposures, input.scope.actions.hostExposures, true) ||
    !templateConsentCovers(input.consent, input.scope)
  )
    return yield* refusal;
  const identity = yield* appMutationLockIdentity({ id: "template-run", kind: "user", root }).pipe(
    mapFailures(() => refusal),
  );
  if (identity.canonicalRoot !== root || !(yield* HeldAppLockKeys).has(identity.key)) return yield* refusal;
  const verifyFinal = Effect.tryPromise({
    try: async () => {
      await verifyRootPin(root, pending.rootPin);
      for (const file of pending.finalFiles) await verifyFinalFile(root, file);
      await verifyRootPin(root, pending.rootPin);
    },
    catch: () => refusal,
  });
  yield* verifyFinal;
  const facts = yield* projectTemplateFacts(root, input.committedLandofile, pending.finalFiles);
  const fingerprint = coveredContentDigest("template-exposure", [
    pending.baseFingerprint,
    pending.rootIdentity,
    pending.finalFiles,
    facts.grants,
  ]);
  if (fingerprint !== input.review.fingerprint || facts.grants.length === 0) return yield* refusal;
  yield* Effect.forEach(facts.checks, (check) => check, { discard: true });
  const store = yield* makeHostApprovalStore(yield* StateStore).pipe(mapFailures(() => refusal));
  yield* store.commit(facts.grants, verifyFinal).pipe(mapFailures(() => refusal));
  return { verifyFinal };
});
