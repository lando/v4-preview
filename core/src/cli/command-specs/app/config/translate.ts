import { RedactionService } from "@lando/redaction/service";
import { Renderer } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { CliInvocation } from "../../../../runtime/invocation-context";
import {
  type AppConfigTranslateResult,
  AppConfigTranslateResultSchema,
  appConfigTranslate,
  renderConfigTranslateResult,
} from "../../../commands/app-config-translate";
import { renderTranslateDiagnostics } from "../../../commands/app-config-translate-output.ts";
import { isMachineResultFormat } from "../../../format-flags";
import type { LandoCommandSpec } from "../../../spec/command-base";
import { extractSpecFlags } from "../../../spec/command-boundary";
import { commandResultFormat } from "../../../spec/input-coercion";
import { Flags } from "../../../spec/metadata";

export const appConfigTranslateSpec: LandoCommandSpec<AppConfigTranslateResult> = {
  resultSchema: AppConfigTranslateResultSchema,
  id: "app:config:translate",
  rendersTable: true,
  summary: "Translate a non-canonical config file into a canonical v4 Landofile.",
  namespace: "app",
  topLevelAlias: false,
  bootstrap: "plugins",
  flags: {
    list: Flags.boolean({
      description: "List installed config translators and their input kinds.",
      default: false,
    }),
    detect: Flags.boolean({
      description: "Detect supported source files without generating a translated Landofile preview.",
      default: false,
    }),
    from: Flags.string({
      description: "Force a specific translator by id instead of autodetecting.",
    }),
    to: Flags.string({
      description: "Target encoder id. Only `lando4` may write; other targets are preview-only.",
      default: "lando4",
    }),
    file: Flags.string({
      description: "Translate an explicit source file (repeatable). Scopes translator input.",
      multiple: true,
    }),
    write: Flags.boolean({
      description:
        "Write the declared v4 Landofile layers through the managed-file transaction; an immutable digest-named backup is kept beside each replaced file.",
      default: false,
    }),
  },
  run: Effect.fn("ConfigTranslateCommand.run")(function* (input: unknown) {
    const flags = extractSpecFlags(input);
    const files = Array.isArray(flags.file)
      ? flags.file.filter((file): file is string => typeof file === "string")
      : undefined;
    const privateFileAccess = yield* PrivateFileAccessService;
    const renderer = yield* Renderer;
    const redaction = yield* RedactionService;
    const sourceEnv = (yield* CliInvocation).env;
    return yield* appConfigTranslate({
      write: flags.write === true,
      list: flags.list === true,
      detect: flags.detect === true,
      ...(typeof flags.from === "string" ? { from: flags.from } : {}),
      ...(typeof flags.to === "string" ? { to: flags.to } : {}),
      ...(files === undefined ? {} : { files }),
      privateFileAccess,
      ...(isMachineResultFormat(commandResultFormat(input))
        ? {}
        : {
            onWriteBlocked: (diagnostics) =>
              redaction
                .forProfile("secrets", { sourceEnv })
                .pipe(
                  Effect.flatMap((redactor) =>
                    renderer.output.stderr(
                      `${redactor.redactString(renderTranslateDiagnostics(diagnostics))}\n`,
                    ),
                  ),
                ),
          }),
    });
  }),
  documentOutput: {
    format: "yaml",
    reason:
      "the default preview emits the translated v4 Landofile itself, the artifact `--write` would persist, so it is a product document rather than the result envelope in another shape. The list, detect and write modes emit status text and use the envelope.",
    when: (input) => {
      const flags = extractSpecFlags(input);
      return flags.list !== true && flags.detect !== true && flags.write !== true;
    },
  },
  render: (result) => renderConfigTranslateResult(result, "yaml"),
};
