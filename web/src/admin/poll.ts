// Each load returns the delay until the next refresh.
export function pollVisible(load: (signal: AbortSignal) => Promise<number | undefined>) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let running = false;

  async function refresh() {
    window.clearTimeout(timer);
    if (document.hidden || running) return;
    running = true;
    const delay = await load(signal);
    running = false;
    if (!signal.aborted && !document.hidden && delay !== undefined) {
      timer = window.setTimeout(refresh, delay);
    }
  }

  document.addEventListener("visibilitychange", refresh, { signal });
  void refresh();
  return () => {
    controller.abort();
    window.clearTimeout(timer);
  };
}
