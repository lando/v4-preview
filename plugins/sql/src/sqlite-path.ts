export const sqliteSidecarPaths = (path: string): ReadonlyArray<string> => [
  `${path}-wal`,
  `${path}-shm`,
  `${path}-journal`,
];
