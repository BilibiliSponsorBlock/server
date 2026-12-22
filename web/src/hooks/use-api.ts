import { useCallback, useEffect, useState } from "react";

class ApiError extends Error {}
type CacheEntry = { data: unknown; at: number; validate: (value: unknown) => boolean };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
const MAX_CACHE_ENTRIES = 30;

function readCache<T>(url: string, validate: (value: unknown) => value is T): { data: T; at: number } | undefined {
  const entry = cache.get(url);
  if (!entry) return undefined;
  if (entry.validate !== validate && !validate(entry.data)) return undefined;
  cache.delete(url);
  cache.set(url, entry);
  return { data: entry.data as T, at: entry.at };
}

function writeCache(url: string, data: unknown, validate: (value: unknown) => boolean) {
  cache.delete(url);
  cache.set(url, { data, at: Date.now(), validate });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function fetchJson<T>(url: string, validate: (value: unknown) => value is T, cacheMs: number): Promise<T> {
  const existing = inflight.get(url);
  if (existing) {
    return existing.then((value) => {
      if (!validate(value)) throw new ApiError("暂时无法读取数据，请稍后重试。");
      return value;
    });
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, 15_000);
  const pending = (async () => {
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
      if (!response.ok) throw new ApiError(response.status === 429 ? "请求有些频繁，请稍后重试。" : "服务暂时不可用，请稍后重试。");
      const result: unknown = await response.json();
      if (!validate(result)) throw new ApiError("暂时无法读取数据，请稍后重试。");
      return result;
    } catch (error) {
      if (timedOut) throw new ApiError("加载时间有点久，请重试。");
      if (error instanceof ApiError) throw error;
      throw new ApiError("网络连接失败，请重试。");
    }
  })().then(result => {
    if (cacheMs > 0 && inflight.get(url) === pending) writeCache(url, result, validate);
    return result;
  }).finally(() => {
    window.clearTimeout(timer);
    if (inflight.get(url) === pending) inflight.delete(url);
  });
  inflight.set(url, pending);
  return pending;
}

export function useApi<T>(url: string, validate: (value: unknown) => value is T, cacheMs = 60_000) {
  const [request, setRequest] = useState(0);
  const [state, setState] = useState<{ url: string; data?: T; error?: string; loading: boolean }>({ url, loading: true });
  useEffect(() => {
    let active = true;
    const cached = cacheMs > 0 ? readCache(url, validate) : undefined;
    const data = cached?.data;
    if (cached && Date.now() - cached.at < cacheMs) {
      setState({ url, data: cached.data, loading: false });
      return;
    }
    setState({ url, data, loading: true });
    void fetchJson(url, validate, cacheMs).then(
      (result) => {
        if (active) setState({ url, data: result, loading: false });
      },
      (error) => {
        if (active) setState({ url, data, loading: false, error: error instanceof Error ? error.message : "网络连接失败，请重试。" });
      },
    );
    return () => { active = false; };
  }, [url, request, validate, cacheMs]);
  const refresh = useCallback(() => {
    cache.delete(url);
    inflight.delete(url);
    setRequest(value => value + 1);
  }, [url]);
  return state.url === url ? { ...state, refresh } : { url, data: undefined, error: undefined, loading: true, refresh };
}
