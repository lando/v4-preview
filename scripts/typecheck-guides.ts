import { buildGuideScenarioAst } from "./build-guide-scenarios.ts";
import { typecheckGuides } from "./guides/dev-guides-pipeline.ts";
import { scenarioGuideIds } from "./guides/dev-guides-selection.ts";

const guides = await buildGuideScenarioAst();
const result = await typecheckGuides(scenarioGuideIds(guides));
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
