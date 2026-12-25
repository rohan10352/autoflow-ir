export const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:8787";

export function getToken(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem("af_token");
}

export function setAuth(token: string, refreshToken: string): void {
  localStorage.setItem("af_token", token);
  localStorage.setItem("af_refresh", refreshToken);
}

export function clearAuth(): void {
  localStorage.removeItem("af_token");
  localStorage.removeItem("af_refresh");
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (res.status === 401) {
    clearAuth();
    if (typeof window !== "undefined") window.location.href = "/login";
    throw new Error("unauthorized");
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
