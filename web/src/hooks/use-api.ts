import { useCallback, useEffect, useState } from "react";

class ApiError extends Error {}
const cache = new Map<string, { data: unknown; at: number }>();
export function useApi<T>(url: string, validate: (value: unknown) => value is T, cacheMs = 60_000) {
  const [request, setRequest] = useState(0);
  const [state, setState] = useState<{ url: string; data?: T; error?: string; loading: boolean }>({ url, loading: true });
  useEffect(() => {
    const controller = new AbortController();
    const cached = cacheMs > 0 ? cache.get(url) : undefined;
    const data = cached && validate(cached.data) ? cached.data : undefined;
    if (data && Date.now() - cached!.at < cacheMs) { setState({ url, data, loading: false }); return; }
    setState({ url, data, loading: true });
    let timedOut = false;
    const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, 15_000);
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
        if (!response.ok) throw new ApiError(response.status === 429 ? "请求有些频繁，请稍后重试。" : "服务暂时不可用，请稍后重试。");
        const result: unknown = await response.json();
        if (!validate(result)) throw new ApiError("暂时无法读取数据，请稍后重试。");
        if (controller.signal.aborted) return;
        if (cacheMs > 0) {
          cache.set(url, { data: result, at: Date.now() });
          if (cache.size > 30) cache.delete(cache.keys().next().value!);
        }
        setState({ url, data: result, loading: false });
      } catch (error) {
        if (controller.signal.aborted && !timedOut) return;
        setState({ url, data, loading: false, error: timedOut ? "加载时间有点久，请重试。" : error instanceof ApiError ? error.message : "网络连接失败，请重试。" });
      } finally { window.clearTimeout(timer); }
    })();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [url, request, validate, cacheMs]);
  const refresh = useCallback(() => { cache.delete(url); setRequest(value => value + 1); }, [url]);
  return state.url === url ? { ...state, refresh } : { url, data: undefined, error: undefined, loading: true, refresh };
}
