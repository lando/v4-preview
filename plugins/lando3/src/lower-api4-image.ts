import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import { isLegacyTagged } from "@lando/sdk/landofile";
import { type ConfigTranslateDiagnostic, isValidImageReference } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import { lowerAssignments } from "./environment.ts";
import { lowerApi4ImageContext } from "./lower-api4-image-context.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  emptyPatch,
  hasPlainObjectPrototype,
} from "./lowering-contract.ts";
import { needsReviewServiceKey, unsupportedBuildSsh } from "./service-diagnostics.ts";

type BaseImage = { readonly kind: "image" | "inline" | "path"; readonly text: string };

const baseImage = (value: string, explicitPath: boolean): BaseImage | undefined => {
  const text = value.trim();
  if (text === "") return undefined;
  if (text.includes("\n") || /^from\s+/iu.test(text)) return { kind: "inline", text: value };
  // Lando 3 checked the filesystem before treating a token as an image reference.
  // Conversion only has Landofile bytes, so ambiguous tokens need a path spelling.
  if (
    explicitPath ||
    /^(?:\.{1,2}\/|\/)|(?:^|\/)Dockerfile(?:\.[^/]+)?$/u.test(text) ||
    (!isValidImageReference(text) && /(?:^|\/)[^/]+\.dockerfile$/iu.test(text))
  )
    return { kind: "path", text };
  return isValidImageReference(text) ? { kind: "image", text } : undefined;
};

const legacyDisabled = (value: unknown): boolean =>
  value === false ||
  value === 0 ||
  value == null ||
  (typeof value === "string" && /^(?:0|false|off|disable|disabled)$/iu.test(value));

export const lowerApi4Image = (image: unknown, ctx: ServiceLoweringContext): LoweringPatch => {
  if (image === undefined) return emptyPatch;
  const cursor = serviceCursor(image, ctx, ["image"]);
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  cursor.take(["image"]);
  if (image === null || image === false) return emptyPatch;
  const mapping = hasPlainObjectPrototype(image) && !isLegacyTagged(image);
  const options = mapping ? image : {};
  const field = options.imagefile || options.dockerfile === undefined ? "imagefile" : "dockerfile";
  const basePath = mapping ? ["image", field] : ["image"];
  const value = typeof image === "string" ? image : options[field];
  if (mapping) cursor.take(basePath);
  const base =
    typeof value === "string"
      ? baseImage(value, field === "dockerfile" && typeof image !== "string")
      : undefined;
  if ((value !== undefined && base === undefined) || (!mapping && typeof image !== "string")) {
    diagnostics.push(
      cursor.rejectTree(
        basePath,
        "This API-4 image does not name a literal image reference, Dockerfile path, or inline Dockerfile.",
        "Supply a literal image reference or an explicit app-relative Dockerfile path.",
      ),
    );
  }
  if (options.imagefile !== undefined && options.dockerfile !== undefined) {
    const ignored = field === "imagefile" ? "dockerfile" : "imagefile";
    diagnostics.push(
      cursor.dropTree(
        ["image", ignored],
        "Lando 3 used imagefile when set and dockerfile only as its fallback.",
        "Keep the selected image or Dockerfile in the converted service.",
      ),
    );
  }

  const context = lowerApi4ImageContext(cursor, base?.kind);
  diagnostics.push(...context.diagnostics);
  if (base?.kind === "inline" && context.renamed && /^\s*(?:COPY|ADD)\s/imu.test(base.text)) {
    diagnostics.push(
      needsReviewServiceKey({
        ctx,
        relative: ["image", "context"],
        message:
          "Lando 3 staged context files at their destination names before the Dockerfile ran; earlier COPY or ADD instructions may refer to those staged names.",
        remediation:
          "Check the original Dockerfile instructions and update any references to use project-relative source paths.",
      }),
    );
  }
  if (options.steps !== undefined) {
    cursor.take(["image", "steps"]);
    if (Array.isArray(options.steps) ? options.steps.length > 0 : Boolean(options.steps)) {
      diagnostics.push(
        cursor.rejectTree(
          ["image", "steps"],
          "Lando 3 generated Dockerfile instructions with group weights and users; conversion does not reproduce that order and execution context.",
          "Move the steps to an explicit Dockerfile in their original execution order, with USER and any required ENV instructions.",
        ),
      );
    }
  }
  if (options.groups !== undefined) {
    diagnostics.push(
      cursor.dropTree(
        ["image", "groups"],
        "Lando 4 does not have Lando 3 image instruction groups.",
        "Use Dockerfile instruction order and USER to express any group ordering or ownership.",
      ),
    );
  }
  if (options.tag !== undefined) {
    diagnostics.push(
      cursor.dropTree(
        ["image", "tag"],
        "Lando 4 derives its own tag for the built image.",
        "If another process needs a fixed tag, build and publish it separately and reference it with image.",
      ),
    );
  }
  for (const key of ["buildkit", "buildx"]) {
    if (options[key] !== undefined)
      diagnostics.push(
        cursor.dropTree(
          ["image", key],
          "Lando 4 uses the selected provider's image builder instead of toggling BuildKit.",
          "Check that your Dockerfile instructions are supported by the provider's builder.",
        ),
      );
  }
  const ssh = options.ssh;
  cursor.mapTo(["image", "ssh"]);
  const mappingSsh = hasPlainObjectPrototype(ssh) && !isLegacyTagged(ssh) ? ssh : undefined;
  const keys = mappingSsh?.keys;
  if (
    ssh === true ||
    (mappingSsh !== undefined &&
      (mappingSsh.agent === undefined ||
        Boolean(mappingSsh.agent) ||
        (Array.isArray(keys) ? keys.length > 0 : Boolean(keys))))
  ) {
    diagnostics.push(unsupportedBuildSsh({ ctx, relative: ["image", "ssh"] }));
  } else if (ssh && !hasPlainObjectPrototype(ssh) && !legacyDisabled(ssh)) {
    diagnostics.push(
      cursor.dropTree(
        ["image", "ssh"],
        "Lando 3 accepted only a boolean or an agent/key mapping for image SSH; it ignored this value.",
        "Use host-side source acquisition if the build needs an authenticated Git repository.",
      ),
    );
  }
  const builds = base?.kind === "path" || base?.kind === "inline" || context.copies.length > 0;
  const build: Record<string, unknown> = { context: "." };
  if (options.args !== undefined) {
    if (builds) {
      // The legacy list parser used just the first two fields of a string assignment.
      const input = Array.isArray(options.args)
        ? options.args.map((entry: unknown) =>
            typeof entry === "string" ? entry.split("=", 2).join("=") : entry,
          )
        : typeof options.args === "string"
          ? [options.args.split("=", 2).join("=")]
          : options.args;
      const args = lowerAssignments(
        input,
        { ctx: { ...ctx, cursor }, relative: ["image", "args"] },
        "build-args",
      );
      diagnostics.push(...args.diagnostics);
      build.args = Object.fromEntries(args.entries.map(({ name, value }) => [name.trim(), value.trim()]));
    } else {
      diagnostics.push(
        cursor.dropTree(
          ["image", "args"],
          "The translated service uses a prebuilt image and does not run a Dockerfile to consume build arguments.",
          "Use an explicit Dockerfile with ARG instructions if these values must affect the image build.",
        ),
      );
    }
  }

  let patch: LoweringPatch["patch"] = {};
  if (base !== undefined) {
    if (base.kind === "path") build.dockerfile = encodeExpressionLiteral(base.text);
    else if (builds) {
      const text = base.kind === "inline" ? base.text : `FROM ${base.text}`;
      build.dockerfile_inline = encodeExpressionLiteral(
        context.copies.length === 0
          ? text
          : `${text}${text.endsWith("\n") ? "" : "\n"}${context.copies.join("\n")}`,
      );
    }
    if (builds) {
      diagnostics.push(
        cursor.rewriteTree(
          basePath,
          "Rewrote the API-4 image as a Lando 4 Dockerfile build.",
          "Keep the Dockerfile and its project-relative context together.",
        ),
      );
      patch = { build };
    } else patch = { image: base.text };
  }
  return {
    patch,
    diagnostics,
    ...(diagnostics.some(({ kind }) => kind === "unsupported") ? { blocked: true } : {}),
  };
};
