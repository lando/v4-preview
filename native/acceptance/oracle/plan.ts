// Prints the reference's answer for one project. Run it from a bootstrapped checkout:
// bun native/acceptance/oracle/plan.ts APP_DIR [create|existing] [declared-first|live]
import { OPTIONS, planApp, planOptions } from "./plan_app.ts";

const { options, rest } = planOptions(process.argv.slice(2));
const [root] = rest;
if (root === undefined || rest.length > 1) throw new Error(`usage: plan.ts APP_DIR ${OPTIONS}`);

const { ok, text } = await planApp(root, options);
await Bun.write(Bun.stdout, text);
if (!ok) process.exitCode = 1;
