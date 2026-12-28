import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import seeds from "@sigstore/tuf/seeds.json" with { type: "json" };
import { formatGeneratedPaths } from "./_codegen-output.ts";

const output = resolve(import.meta.dirname, "../engine/src/update/generated/sigstore-trusted-root.ts");

// The npm lockfile pins the TUF package and Renovate updates it. Only its
// public-good trusted root target is embedded; no TUF client or cache ships.
const target = seeds["https://tuf-repo-cdn.sigstore.dev"]?.targets["trusted_root.json"];
if (typeof target !== "string" || target.length === 0) {
  throw new Error("The pinned @sigstore/tuf package must seed the public-good trusted_root.json target.");
}
const root: unknown = JSON.parse(Buffer.from(target, "base64").toString("utf8"));
await mkdir(dirname(output), { recursive: true });
await Bun.write(
  output,
  `/**
 * **GENERATED FILE** — do not edit by hand.
 *
 * Regenerate via \`bun run scripts/build-sigstore-trusted-root.ts\`.
 */
export const sigstoreTrustedRoot = ${JSON.stringify(root, null, 2)};
`,
);
await formatGeneratedPaths([output]);
