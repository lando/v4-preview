import { templateStepId } from "@lando/scaffold/template";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type {
  CreateResult,
  PromptAnswer,
  TemplateDescription,
  TemplateProvenance,
  TemplateTarget,
} from "@lando/sdk/schema";
import {
  type UiKvItem,
  uiCallout,
  uiCode,
  uiDiff,
  uiDocument,
  uiKv,
  uiList,
  uiSection,
  uiTable,
  uiText,
} from "@lando/sdk/ui";
import { uiDocumentResult } from "../ui-render";
import { countFooter } from "./panel-counts";

type TemplateRunResult = Exclude<CreateResult, TemplateDescription>;

/** How a template can be used, in the words `lando templates` shows. */
export const templateUse = (target: TemplateTarget): string => {
  switch (target) {
    case "new":
      return "new project";
    case "existing":
      return "add to a project";
    case "either":
      return "either";
    default:
      return target satisfies never;
  }
};

const useText = ({ target, template: { id }, source }: TemplateDescription): string => {
  const create = `lando create ${source.kind === "bundled" ? id : "<template>"}`;
  switch (target) {
    case "new":
      return `new project (${create} <folder>)`;
    case "existing":
      return `add to a project (${create} --add)`;
    case "either":
      return `new project (${create} <folder>) or add to a project (${create} --add)`;
    default:
      return target satisfies never;
  }
};

const provenanceText = (source: TemplateProvenance): string => {
  switch (source.kind) {
    case "bundled":
    case "local":
      return `${source.kind} template`;
    case "git":
    case "index":
      return `${source.url}${source.subdir === undefined ? "" : `#${source.subdir}`} at ${source.commit}`;
    default:
      return source satisfies never;
  }
};

const answerText = (value: PromptAnswer): string => (Array.isArray(value) ? value.join(", ") : String(value));

const questionInput = (question: TemplateDescription["questions"][number]) =>
  question.flag ? `--${question.flag}` : `--answer ${question.address}=…`;

const addToText = (addTo: string) => `${addTo}/<name>`;

/** An expression default depends on the run; `--format=json` carries its source. */
const defaultText = (value: PromptAnswer) =>
  typeof value === "string" && value.includes("{{") ? "chosen when you run it" : answerText(value);

const questionPrompt = (question: TemplateDescription["questions"][number]) =>
  question.default === undefined
    ? question.message
    : `${question.message} (default: ${defaultText(question.default)})`;

const compatibilityText = ({
  runningVersion,
  satisfied,
}: NonNullable<TemplateDescription["landoCompatibility"]>) =>
  `${runningVersion} (${satisfied ? "compatible" : "incompatible"})`;

type DescribedStep = NonNullable<TemplateDescription["steps"]>[number];

const stepKind = (step: DescribedStep): string => {
  if ("files" in step) return "files";
  if ("message" in step) return "message";
  if ("template" in step) return `template ${step.template}`;
  return "lando";
};

const approvalText = ({ requirement, trustReasons }: TemplateDescription["approval"]) =>
  trustReasons.length === 0 ? requirement : `${requirement} (${trustReasons.join(", ")})`;

export const renderTemplateDescription = (result: TemplateDescription) => {
  const { template, approval, landoCompatibility, checks = [], steps = [] } = result;
  const files = "files" in result ? result.files : [];
  const requiresLando = result.requires?.lando;
  const requiresPlugins = result.requires?.plugins ?? [];
  const values = Object.entries(result.values);
  const plain = () =>
    [
      `${template.title} (${template.id} ${template.version})`,
      template.description,
      `Source: ${provenanceText(result.source)}`,
      `Use: ${useText(result)}`,
      ...(result.addTo === undefined ? [] : [`Adds to: ${addToText(result.addTo)}`]),
      ...(result.extends ? [`Extends ${result.extends.source} template: ${result.extends.id}`] : []),
      ...(requiresLando === undefined ? [] : [`Requires Lando: ${requiresLando}`]),
      ...(requiresPlugins.length === 0 ? [] : [`Requires plugins: ${requiresPlugins.join(", ")}`]),
      ...(landoCompatibility === undefined
        ? []
        : [`Running Lando: ${compatibilityText(landoCompatibility)}`]),
      `Approval: ${approvalText(approval)}`,
      ...result.questions.map((q) => `${questionInput(q)} (${q.type})  ${questionPrompt(q)}`),
      ...values.map(([name, expression]) => `Value ${name}: ${expression}`),
      ...steps.map((step, index) => `Step ${templateStepId(step, index)}: ${stepKind(step)}`),
      ...files.map(({ action, path }) => `${action}  ${path}`),
      ...checks.map(({ message }) => `Check: ${message}`),
    ]
      .map((line) => escapeDiagnosticText(line))
      .join("\n");
  const kv: UiKvItem[] = [
    { label: "source", value: escapeDiagnosticText(provenanceText(result.source)) },
    { label: "use", value: escapeDiagnosticText(useText(result)) },
    ...(result.addTo === undefined
      ? []
      : [{ label: "adds to", value: escapeDiagnosticText(addToText(result.addTo)) }]),
    ...(result.extends
      ? [{ label: "extends", value: escapeDiagnosticText(`${result.extends.id} (${result.extends.source})`) }]
      : []),
    ...(requiresLando === undefined
      ? []
      : [{ label: "requires", value: escapeDiagnosticText(`Lando ${requiresLando}`) }]),
    ...(requiresPlugins.length === 0
      ? []
      : [{ label: "requires plugins", value: escapeDiagnosticText(requiresPlugins.join(", ")) }]),
    ...(landoCompatibility === undefined
      ? []
      : [
          {
            label: "running Lando",
            value: escapeDiagnosticText(compatibilityText(landoCompatibility)),
            tone: landoCompatibility.satisfied ? ("ok" as const) : ("error" as const),
          },
        ]),
    { label: "approval", value: escapeDiagnosticText(approvalText(approval)) },
  ];
  const sections = [
    ...(result.questions.length === 0
      ? []
      : [
          uiSection("Questions", [
            uiTable(
              ["INPUT", "TYPE", "PROMPT"],
              result.questions.map((q) => [
                escapeDiagnosticText(questionInput(q)),
                escapeDiagnosticText(q.type),
                escapeDiagnosticText(questionPrompt(q)),
              ]),
            ),
          ]),
        ]),
    ...(values.length === 0
      ? []
      : [
          uiSection("Values", [
            uiTable(
              ["NAME", "EXPRESSION"],
              values.map(([name, expression]) => [
                escapeDiagnosticText(name),
                escapeDiagnosticText(expression),
              ]),
            ),
          ]),
        ]),
    ...(steps.length === 0
      ? []
      : [
          uiSection("Steps", [
            uiTable(
              ["ID", "KIND"],
              steps.map((step, index) => [
                escapeDiagnosticText(templateStepId(step, index)),
                escapeDiagnosticText(stepKind(step)),
              ]),
            ),
          ]),
        ]),
    ...(files.length === 0
      ? []
      : [
          uiSection("Files", [
            uiDiff(
              files.map(({ action, path }) => ({
                kind: "add" as const,
                path: escapeDiagnosticText(path),
                after: action,
              })),
            ),
          ]),
        ]),
    ...(checks.length === 0
      ? []
      : [
          uiSection("Checks", [
            uiList(
              checks.map(({ message }) => escapeDiagnosticText(message)),
              { style: "bullet" },
            ),
          ]),
        ]),
  ];
  return uiDocumentResult(
    uiDocument({
      title: escapeDiagnosticText(template.title),
      tone: landoCompatibility?.satisfied === false ? "error" : "info",
      subtitle: escapeDiagnosticText(`${template.id} ${template.version} · ${template.description}`),
      blocks: [uiKv(kv)],
      ...(sections.length === 0 ? {} : { sections }),
      ...countFooter(result.questions.length, "question"),
    }),
    plain,
  );
};

export const renderCreateResult = (result: TemplateRunResult) => {
  const planned = result.status === "planned";
  const heading = `${planned ? "Planned" : "Applied"} ${result.template.id}`;
  const remote = result.source.kind === "git" || result.source.kind === "index";
  const approval = planned ? result.approval.requirement : result.consent;
  const planDigest =
    planned && result.approval.requirement === "consent" ? result.approval.planDigest : undefined;
  const kv: UiKvItem[] = [
    ...(remote ? [{ label: "source", value: escapeDiagnosticText(provenanceText(result.source)) }] : []),
    ...(approval === "exempt" ? [] : [{ label: planned ? "approval" : "consent", value: approval }]),
  ];
  const plain = () =>
    [
      `${heading} at ${result.project}`,
      ...kv.map(({ label, value }) => `${label[0]?.toUpperCase()}${label.slice(1)}: ${value}`),
      ...result.files.map((f) => `${f.action}  ${f.path}`),
      ...result.messages,
      ...(planDigest === undefined
        ? []
        : [`--approve ${planDigest}`, "Rerun the same command with this flag to write these files."]),
    ]
      .map((line) => escapeDiagnosticText(line))
      .join("\n");
  return uiDocumentResult(
    uiDocument({
      title: escapeDiagnosticText(heading),
      tone: planned ? "info" : "ok",
      subtitle: escapeDiagnosticText(result.project),
      blocks: [
        ...(planned
          ? [uiCallout("Dry run — no files were written.", { tone: "warn", title: "Preview" })]
          : []),
        ...(kv.length === 0 ? [] : [uiKv(kv)]),
      ],
      sections: [
        uiSection("Files", [
          uiDiff(
            result.files.map((f) => ({
              kind: f.existed ? ("change" as const) : ("add" as const),
              path: escapeDiagnosticText(f.path),
              after: escapeDiagnosticText(f.action),
            })),
            { empty: "(none)" },
          ),
        ]),
        ...(result.messages.length === 0
          ? []
          : [
              uiSection("Notes", [
                uiList(
                  result.messages.map((message) => escapeDiagnosticText(message)),
                  { style: "bullet" },
                ),
              ]),
            ]),
        ...(planDigest === undefined
          ? []
          : [
              uiSection("Apply this plan", [
                uiCode(`--approve ${planDigest}`),
                uiText("Rerun the same command with this flag to write these files."),
              ]),
            ]),
      ],
      ...countFooter(result.files.length, "file"),
    }),
    plain,
  );
};
