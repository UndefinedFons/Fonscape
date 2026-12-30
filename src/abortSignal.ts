/**
 * Browser-compatible timeout/abort helper for the declared Vite build target
 * (`chrome87`, `edge88`, `firefox78`, `safari14`), where `AbortSignal.any()`
 * and `AbortSignal.timeout()` are unavailable.
 */
export function createTimeoutSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = () => {
    controller.abort(parent?.reason);
  };

  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener("abort", onParentAbort, { once: true });
  }

  timer = setTimeout(() => {
    const reason = typeof DOMException === "function"
      ? new DOMException("The operation timed out.", "TimeoutError")
      : new Error("The operation timed out.");
    controller.abort(reason);
  }, timeoutMs);

  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (parent) parent.removeEventListener("abort", onParentAbort);
  };

  return { signal: controller.signal, cleanup };
}
