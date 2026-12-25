/** Private wire contract shared with the static Go exec-run helper. */
const FRAME_DATA = 0;
const FRAME_EOF = 1;
const FRAME_SIGNAL = 2;
const FRAME_RESIZE = 3;

export const execDataFrames = function* (bytes: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += 65_536) {
    const payload = bytes.subarray(offset, offset + 65_536);
    const frame = new Uint8Array(5 + payload.length);
    frame[0] = FRAME_DATA;
    new DataView(frame.buffer).setUint32(1, payload.length);
    frame.set(payload, 5);
    yield frame;
  }
};

export const execEofFrame = (): Uint8Array => new Uint8Array([FRAME_EOF, 0, 0, 0, 0]);
export const execSignalFrame = (signal: AbortSignal | undefined): Uint8Array =>
  new Uint8Array([FRAME_SIGNAL, 0, 0, 0, 1, signal?.reason === "SIGINT" ? 2 : 15]);

const MAX_TERMINAL_DIMENSION = 65_535;
const DEFAULT_TERMINAL_SIZE = { columns: 80, rows: 24 } as const;

const validTerminalDimension = (value: number | undefined): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;

const terminalDimension = (value: number | undefined, fallback: number): number =>
  validTerminalDimension(value) ? value : fallback;

/** A resize frame, or nothing when the event cannot describe a terminal (`cols` and `rows` are >= 1). */
export const execResizeFrame = (size: {
  readonly columns: number;
  readonly rows: number;
}): Uint8Array | undefined => {
  if (!validTerminalDimension(size.columns) || !validTerminalDimension(size.rows)) return undefined;
  const frame = new Uint8Array(9);
  frame[0] = FRAME_RESIZE;
  const view = new DataView(frame.buffer);
  view.setUint32(1, 4);
  view.setUint16(5, size.columns);
  view.setUint16(7, size.rows);
  return frame;
};

/** The `--tty <cols>x<rows>` value; an unknown or zero dimension reports the conventional 80x24. */
export const terminalSizeArgument = (size?: { readonly columns?: number; readonly rows?: number }): string =>
  `${terminalDimension(size?.columns, DEFAULT_TERMINAL_SIZE.columns)}x${terminalDimension(size?.rows, DEFAULT_TERMINAL_SIZE.rows)}`;
