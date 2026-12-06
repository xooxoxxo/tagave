/** True inside a frame (or when the browser will not say): then nothing can be approved (clickjacking). */
export function isFramed(win: { top: unknown; self: unknown } = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}
