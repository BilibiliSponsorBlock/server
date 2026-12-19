export async function api<T>(route: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/admin/api/${route}`, {
    method: body ? "POST" : "GET",
    headers: { "X-BSB-Admin": "1", ...(body && { "Content-Type": "application/json" }) },
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (response.status === 401 && !["verify", "login", "setup"].includes(route)) {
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
}
