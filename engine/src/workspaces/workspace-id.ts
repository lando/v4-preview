/** The same use-marker path component must work on every target platform. */
export const isWorkspacePathId = (id: string) =>
  /^[A-Za-z0-9_-]{1,255}$/u.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(id);
