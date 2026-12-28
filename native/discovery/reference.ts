// Test only. Read the compiled reference's cold index from a disposable app.
import { readColdAppCommandIndex } from "../../engine/src/cache/command-index-cold";

const env = process.env;
const result = await readColdAppCommandIndex({ cwd: process.argv[2] ?? ".", env, paths: { env } });
if (result.status !== "fresh") throw Error(result.status);
const p = result.payload;
if (
  p.sourceEnvironment._tag !== "Names" ||
  p.sourceEnvironment.names.length ||
  p.sourceScripts?.length ||
  p.sourceReferencedFiles?.length ||
  p.sourceLocalIncludePaths?.length ||
  p.versionConstraints?.length ||
  p.sourceProjectFiles.some((f) => f.present)
)
  throw Error("Unexpected dependencies");
console.log(
  JSON.stringify({
    name: p.appName,
    aliases: {
      enabled: p.aliasPolicy?.enabled ?? true,
      excludes: p.aliasPolicy?.excludes ?? [],
      custom: Object.entries(p.aliasPolicy?.custom ?? {}).map(([name, id]) => ({ name, id })),
    },
    services: p.services,
    files: p.sourceProjectFiles.map((f) => f.path),
    tasks: p.entries.map((e) => {
      if (e.sourceKind !== "tooling" || e.visibility !== "public" || e._tag === "Unavailable")
        throw Error(e.id);
      const ready = e._tag === "Ready";
      const inputs = ready
        ? [...e.input.flags, ...e.input.args].map((i) => ({
            name: i.name,
            flag: "boolean" in i,
            short: "alias" in i ? (i.alias ?? "") : "",
            boolean: "boolean" in i && i.boolean,
            options: "choices" in i ? (i.choices ?? []) : [],
            description: i.description ?? "",
            sensitive: i.sensitive,
          }))
        : [];
      return {
        name: e.id.slice(4),
        summary: e.summary,
        ready,
        inputs,
        tail: ready && e.wrapper ? "all" : "none",
        more: ready && e.input.acceptsArguments && inputs.length === 0,
      };
    }),
  }),
);
