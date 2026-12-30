// Plans many projects in one process, each to OUT_DIR/<project folder>.json as plan.ts prints it:
// bun native/acceptance/oracle/plans.ts OUT_DIR [create|existing] [declared-first|live] APP_DIR...
import { basename, join } from "node:path";
import { OPTIONS, planApp, planOptions } from "./plan_app.ts";

const { options, rest } = planOptions(process.argv.slice(2));
const [out, ...roots] = rest;
if (out === undefined || roots.length === 0) throw new Error(`usage: plans.ts OUT_DIR ${OPTIONS} APP_DIR...`);

for (const root of roots) await Bun.write(join(out, `${basename(root)}.json`), (await planApp(root, options)).text);
