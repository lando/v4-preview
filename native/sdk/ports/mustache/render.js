({ args, flags }) => {
  const failure = (code, message, remediation) => ({ kind: "failure", code, message, remediation });
  if (args.length !== 1) return failure("arguments", "Expected one template.", "Pass the template after --.");
  const [source] = args;
  let context;
  try {
    context = JSON.parse(flags.context ?? "{}");
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return failure("context", "Invalid render context.", "Pass --context with a JSON object.");
  }
  if (!context || typeof context !== "object" || Array.isArray(context)) {
    return failure("context", "Invalid render context.", "Pass --context with a JSON object.");
  }
  try {
    Mustache.parse(source);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const match = /at (\d+)/.exec(error.message);
    const lines = source.slice(0, Number(match?.[1])).split("\n");
    return failure(
      "template-compile",
      `Malformed template at ${lines.length}:${lines[lines.length - 1].length + 1}.`,
      "Check the opening and closing tags.",
    );
  }
  const view = context.scope === "landofile" ? context : (context.vars ?? {});
  try {
    const result = Mustache.render(source, view, undefined, { escape: (value) => value });
    return { kind: "result", result, text: JSON.stringify(result) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return failure("template-render", "Could not render the template.", "Check the render context.");
  }
};
