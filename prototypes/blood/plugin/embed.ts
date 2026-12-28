import { manifest } from "./contract.ts";

const source = await Bun.file("greeting.js").bytes();
await Bun.write(
  ".build/bundle.h",
  `
static const char plugin_source[] = { ${source.join(",")}, 0 };
static const char command[] = ${JSON.stringify(manifest.command)};
`,
);
