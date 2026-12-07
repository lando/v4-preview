import { NoOperationTraceWriter, isBasicExpression, isString } from "@actions/workflow-parser";
import { ACTION_ROOT } from "@actions/workflow-parser/actions/action-constants";
import { getActionSchema } from "@actions/workflow-parser/actions/action-schema";
import {
  TemplateContext,
  TemplateValidationErrors,
} from "@actions/workflow-parser/templates/template-context";
import { readTemplate } from "@actions/workflow-parser/templates/template-reader";
import { StringToken } from "@actions/workflow-parser/templates/tokens/string-token";
import { TemplateToken } from "@actions/workflow-parser/templates/tokens/template-token";
import type { TokenRange } from "@actions/workflow-parser/templates/tokens/token-range";
import { WORKFLOW_ROOT } from "@actions/workflow-parser/workflows/workflow-constants";
import { getWorkflowSchema } from "@actions/workflow-parser/workflows/workflow-schema";
import { YamlObjectReader } from "@actions/workflow-parser/workflows/yaml-object-reader";
import { limits } from "../diagnostics.ts";

const blockRanges = new WeakMap<TemplateToken, TokenRange>();
export const yamlTokenPosition = (token?: TemplateToken) =>
  token === undefined ? undefined : (blockRanges.get(token) ?? token.range)?.start;

class BlockLocations {
  private readonly rangesByLine = new Map<number, TokenRange>();

  add(range: TokenRange) {
    if (this.rangesByLine.has(range.start.line)) return;
    const lastLine = range.end.column === 1 ? range.end.line - 1 : range.end.line;
    for (let line = range.start.line; line <= lastLine; line++) this.rangesByLine.set(line, range);
  }

  get(token: TemplateToken): TokenRange | undefined {
    if ((!isBasicExpression(token) && !isString(token)) || token.blockScalarHeader === undefined)
      return undefined;
    return token.line === undefined ? undefined : this.rangesByLine.get(token.line);
  }
}

// The pinned template reader interpolates block scalars from raw YAML source
// (actions/languageservices#400). Drop this reader once a pin that decodes them lands.
class DecodedBlockReader extends YamlObjectReader {
  constructor(
    fileId: number,
    content: string,
    private readonly blocks: BlockLocations,
  ) {
    super(fileId, content);
  }

  override allowLiteral() {
    const token = super.allowLiteral();
    if (
      token === undefined ||
      !isString(token) ||
      token.blockScalarHeader === undefined ||
      !token.value.includes("${{")
    )
      return token;
    if (token.range !== undefined) this.blocks.add(token.range);
    // The pin scans raw CST text in multiline tokens when source is present.
    return new StringToken(
      token.file,
      token.range,
      token.value,
      token.definitionInfo,
      undefined,
      token.blockScalarHeader,
    );
  }
}

class YamlTemplateContext extends TemplateContext {
  constructor(
    kind: "workflow" | "action",
    private readonly blocks: BlockLocations,
  ) {
    super(
      new TemplateValidationErrors(limits.errors + 1, 200),
      kind === "workflow" ? getWorkflowSchema() : getActionSchema(),
      new NoOperationTraceWriter(),
    );
  }

  override error(token: TemplateToken | number | undefined, error: unknown, range?: TokenRange) {
    if (token instanceof TemplateToken) {
      // Decoded block offsets are not YAML coordinates, including on sole expression tokens.
      const block = this.blocks.get(token);
      if (block !== undefined) super.error(token.file, error, block);
      else if (typeof error === "string") super.error(token, error, range);
      else if (error instanceof Error) super.error(token, error, range);
      else super.error(token, error);
    } else super.error(token, error, range);
  }
}

export const readYamlTemplate = (
  name: string,
  content: string,
  kind: "workflow" | "action",
): { readonly context: TemplateContext; readonly value: TemplateToken | undefined } => {
  const blocks = new BlockLocations();
  const context = new YamlTemplateContext(kind, blocks);
  const fileId = context.getFileId(name);
  const reader = new DecodedBlockReader(fileId, content, blocks);
  if (reader.errors.length > 0) {
    for (const error of reader.errors) context.error(fileId, error.message, error.range);
    return { context, value: undefined };
  }
  const value = readTemplate(context, kind === "workflow" ? WORKFLOW_ROOT : ACTION_ROOT, reader, fileId);
  if (value !== undefined) {
    for (const [, token] of TemplateToken.traverse(value)) {
      const range = blocks.get(token);
      if (range !== undefined) blockRanges.set(token, range);
    }
  }
  return { context, value };
};
