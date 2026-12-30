import { runCli } from "@lando/core/cli";

await runCli({ argv: process.argv.slice(2), rootUrl: import.meta.url });
