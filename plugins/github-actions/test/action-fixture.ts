import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import {
  parseActionReference,
  resolveFixtureReference,
  verifyFixtureSource,
} from "../src/actions/source/index.ts";

const nodeAction = "name: fixture\ndescription: fixture\nruns:\n  using: node24\n  main: main.js\n";

/** A fixture-verified action source for `owner/fixture` at a fixed commit, with the given metadata. */
export const verifiedFixture = async (metadata = nodeAction) => {
  const commit = "a".repeat(40);
  const uses = `owner/fixture@${commit}`;
  const reference = await Effect.runPromise(parseActionReference(uses, { file: "ci.yml" }));
  if (reference.kind !== "repository") throw new Error("expected repository");
  const resolved = await Effect.runPromise(resolveFixtureReference(reference));
  const files = [
    { path: "action.yml", bytes: new TextEncoder().encode(metadata) },
    { path: "LICENSE", bytes: new TextEncoder().encode("MIT fixture license\n") },
  ];
  const verified = await Effect.runPromise(
    verifyFixtureSource(
      resolved,
      {
        origin: "https://github.com",
        repository: "owner/fixture",
        commit,
        subpath: "",
        metadataPath: "action.yml",
        files: files.map((file) => ({
          path: file.path,
          size: file.bytes.length,
          sha256: sha256Hex(file.bytes),
        })),
        licenses: ["LICENSE"],
      },
      files,
    ),
  );
  return { verified, uses };
};
