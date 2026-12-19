const writing = new Set<string>();
const authRoutes = new Set(["verify", "login", "setup"]);

export async function api<T>(route: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (body && writing.has(route)) throw new Error("操作正在处理中，请勿重复提交");
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = authRoutes.has(route) ? 30_000 : 15_000;
  const timer = setTimeout(() => controller.abort(), timeout);
  if (body) writing.add(route);
  try {
    const response = await fetch(`/admin/api/${route}`, {
      method: body ? "POST" : "GET",
      headers: { "X-BSB-Admin": "1", ...(body && { "Content-Type": "application/json" }) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (response.status === 401 && !authRoutes.has(route) && route !== "session") {
      window.dispatchEvent(new Event("admin:expired"));
    }
    if (!response.headers.get("content-type")?.includes("application/json")) {
      throw new Error(`管理服务响应异常 (${response.status})`);
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data?.error || `请求失败 (${response.status})`);
    if (route === "logout" && typeof BroadcastChannel === "function") {
      const channel = new BroadcastChannel("bsb-admin-session");
      channel.postMessage("logout");
      channel.close();
    }
    return data as T;
  } catch (error) {
    signal?.throwIfAborted();
    const hint = body ? "请先刷新确认操作结果。" : "请稍后重试。";
    if (controller.signal.aborted) throw new Error(`请求超时，${hint}`);
    if (error instanceof TypeError) throw new Error(`网络连接异常，${hint}`);
    if (error instanceof SyntaxError) throw new Error(`管理服务返回了无效的数据，${hint}`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    if (body) writing.delete(route);
  }
}
