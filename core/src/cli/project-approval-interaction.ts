/** Project approval prompts require a text invocation and an eligible interaction driver. */
export const projectApprovalPromptEligible = (
  output: { readonly rendererMode: string; readonly resultFormat: string },
  commandArgv: ReadonlyArray<string>,
): boolean => {
  const terminator = commandArgv.indexOf("--");
  const options = terminator === -1 ? commandArgv : commandArgv.slice(0, terminator);
  return (
    output.rendererMode !== "json" &&
    output.resultFormat === "text" &&
    !options.includes("--no-interactive") &&
    !options.includes("--no-interactive=true")
  );
};
