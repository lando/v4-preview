import { appendFileSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { installProtectedFixture } from "../../../src/cli/templates/protected-fixture-context.ts";

const parent = realpathSync(process.cwd());
const root = join(parent, "site-news");
const present = lstatSync(root, { bigint: true, throwIfNoEntry: false });
const identity = present ?? lstatSync(parent, { bigint: true });
if (!identity.isDirectory() || identity.uid !== BigInt(process.getuid?.() ?? -1))
  throw new Error("Invalid protected fixture root.");
installProtectedFixture({
  root,
  device: identity.dev,
  inode: identity.ino,
  ...(present === undefined ? { missing: true as const } : {}),
  checkpoint: (point) => {
    if (process.env.LANDO_TEST_PROTECTED_INTERRUPT === point) process.kill(process.pid, "SIGKILL");
  },
});
if (process.env.LANDO_TEST_CAPTURE_PROTECTED_EVENTS === "1") {
  const { runCli } = await import("../../../src/cli/index.ts");
  const { processInvocationContext } = await import("../../../src/runtime/invocation-context.ts");
  const { cliUserArgv } = await import("../../../src/cli/user-argv.ts");
  const context = processInvocationContext();
  await runCli({
    argv: cliUserArgv(Bun.argv),
    rootUrl: import.meta.url,
    context: {
      ...context,
      observeEvent: (event) =>
        appendFileSync(join(context.cwd, "fixture-events.ndjson"), `${JSON.stringify(event)}\n`, {
          mode: 0o600,
        }),
    },
  });
} else await import("../../../bin/lando.ts");
