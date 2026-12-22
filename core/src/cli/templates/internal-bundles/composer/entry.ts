// Private manifest data. A trusted caller must select this entry directly.
const identity = {
  sourceKind: "bundled",
  packageName: "@lando/core",
  templateId: "composer-project",
  manifestVersion: "0.1.0",
} as const;

const source = {
  answers: {
    package: { type: "text", required: true },
    version: { type: "text", required: false },
    scripts: { type: "boolean", default: true },
  },
  steps: [
    {
      id: "generate-project",
      directory: "staging",
      argv: [
        "composer",
        "create-project",
        { publicAnswer: "package" },
        ".",
        { optionalPublicAnswer: "version" },
        "--no-install",
        "--no-scripts",
        "--no-interaction",
      ],
    },
    {
      id: "root-hook",
      directory: "project",
      scripts: true,
      declaredHook: "post-root-package-install",
      argv: ["composer", "run-script", "post-root-package-install"],
    },
    {
      id: "install",
      directory: "project",
      scripts: true,
      argv: ["composer", "install", "--no-interaction"],
    },
    {
      id: "install-without-scripts",
      directory: "project",
      scripts: false,
      argv: ["composer", "install", "--no-interaction", "--no-scripts"],
    },
    {
      id: "create-hook",
      directory: "project",
      scripts: true,
      declaredHook: "post-create-project-cmd",
      argv: ["composer", "run-script", "post-create-project-cmd"],
    },
  ],
} as const;

export const composerInternalBundle = {
  identity,
  source,
  digestInputs: ["lando:internal-template:v1", identity, source],
} as const;
