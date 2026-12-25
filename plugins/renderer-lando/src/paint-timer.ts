// Paint while a command is alive. The controller clears these handles when its region closes.
export const schedulePaint = (paint: () => void, delayMs: number) => setTimeout(paint, delayMs).unref();
export const repeatPaint = (paint: () => void, intervalMs: number) => setInterval(paint, intervalMs).unref();
