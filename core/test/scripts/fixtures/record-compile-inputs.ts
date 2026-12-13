// Observe the real compile before the wrapper removes its staging directory.
const compile = Bun.build;
Bun.build = async (config: Bun.BuildConfig): Promise<Bun.BuildOutput> => {
  const result = await compile({ ...config, metafile: true });
  if (typeof config.compile !== "object" || !config.compile.outfile || !result.metafile)
    throw new Error("Expected a compiled binary with a build metafile");
  const archive = config.entrypoints.find((path) => path.endsWith(".tar.gz"));
  if (archive === undefined) throw new Error("Missing embedded authoring archive");
  await Bun.write(`${config.compile.outfile}.tar.gz`, Bun.file(archive));
  await Bun.write(`${config.compile.outfile}.json`, JSON.stringify(result.metafile));
  return result;
};
