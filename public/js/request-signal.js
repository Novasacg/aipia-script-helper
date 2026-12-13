export function combineSignals(first, second) {
  if (first.aborted) return first;
  if (second.aborted) return second;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([first, second]);

  const controller = new AbortController();
  function abort(event) {
    first.removeEventListener("abort", abort);
    second.removeEventListener("abort", abort);
    controller.abort(event.target.reason);
  }
  first.addEventListener("abort", abort);
  second.addEventListener("abort", abort);
  return controller.signal;
}

export function timeoutSignal(ms, signal) {
  if (signal?.aborted) return signal;
  if (typeof AbortSignal.timeout === "function") {
    const timeout = AbortSignal.timeout(ms);
    return signal ? combineSignals(signal, timeout) : timeout;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("请求超时", "TimeoutError")), ms);
  if (!signal) return controller.signal;
  const combined = combineSignals(signal, controller.signal);
  combined.addEventListener("abort", () => clearTimeout(timer), { once: true });
  return combined;
}
