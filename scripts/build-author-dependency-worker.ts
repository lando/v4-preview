import { resolve } from "node:path";
import { writeFormattedOutput } from "./_codegen-output.ts";

const source = resolve(import.meta.dirname, "../landofile/src");
const build = await Bun.build({
  entrypoints: [resolve(source, "author-dependency-closure-worker.ts")],
  target: "bun",
  format: "esm",
  minify: true,
  sourcemap: "none",
});
const worker = build.outputs[0];
if (!build.success || worker === undefined || build.outputs.length !== 1) {
  throw new AggregateError(build.logs, "Could not bundle the author dependency worker.");
}
await writeFormattedOutput(
  resolve(source, "generated/author-dependency-worker.ts"),
  `/** **GENERATED FILE** — do not edit by hand. Regenerate via bun run codegen. */\nexport const authorDependencyWorker = ${JSON.stringify(await worker.text())};\n`,
);
