import { Effect } from "effect";
import { createStaged } from "../src/staged-create.ts";

const [root, journalRoot] = process.argv.slice(2);
if (root === undefined || journalRoot === undefined)
  throw new Error("Expected a destination and a data root.");

// Announce the staged files, then wait for the parent's SIGKILL.
await Effect.runPromise(
  createStaged({
    root,
    files: [{ path: "docs/a.txt", content: new TextEncoder().encode("killed") }],
    last: ".lando.yml",
    fill: () =>
      Effect.andThen(
        Effect.sync(() => process.stdout.write("staged\n")),
        // Effect.never alone lets the process exit by itself.
        Effect.callback<never>(() => void setInterval(() => {}, 1000)),
      ),
    journalRoot,
    // No file here is private.
    privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
  }),
);
