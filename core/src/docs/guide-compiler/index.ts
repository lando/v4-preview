/** Guide authoring compiler surface shared by generation and docs presentation. */
export { SERIALIZED_FIXTURE_FILES, isSerializedElement } from "./llms-serialization.ts";
export { firstYaml, parseFrontmatter, processor, propsOf } from "./mdx.ts";
export { parseGuideRoot, parseGuideScenarioAst } from "./parser.ts";
export type { GuidePresentation, PresentationContext } from "./presentation.ts";
export { projectGuidePresentation } from "./presentation.ts";
