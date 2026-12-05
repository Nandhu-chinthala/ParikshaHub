const API = import.meta.env.VITE_API_URL ?? 'http://localhost:4001';
const EXAM = import.meta.env.VITE_EXAM_URL ?? 'http://localhost:4002';
export const GATEWAY = import.meta.env.VITE_GATEWAY_URL ?? 'http://localhost:5001';
const CONTROL_KEY = import.meta.env.VITE_GATEWAY_CONTROL_KEY ?? 'dev-control-key'; // simulator-only dev key

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: unknown) { super(message); }
}

export const session = {
  get token(): string | null { try { return localStorage.getItem('token'); } catch { return null; } },
  get role(): string | null { try { return localStorage.getItem('role'); } catch { return null; } },
  set(token: string, role: string) { localStorage.setItem('token', token); localStorage.setItem('role', role); },
  clear() { localStorage.removeItem('token'); localStorage.removeItem('role'); },
};

type Opts = { method?: string; body?: unknown; headers?: Record<string, string> };

async function request<T>(base: string, path: string, opts: Opts = {}): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method: opts.method ?? 'GET',
      headers: { 'content-type': 'application/json', ...(session.token ? { authorization: `Bearer ${session.token}` } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Is the platform running?');
  }
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, json?.error?.message ?? `Request failed (${res.status})`, json?.error?.code, json?.error?.details);
  return { status: res.status, data: json as T };
}

/** application-service: identity, applications, payments. */
export const api = <T,>(path: string, opts?: Opts) => request<T>(API, path, opts);
/** examination-service: seat, admit card, allocation. The same JWT is accepted by every service. */
export const examApi = <T,>(path: string, opts?: Opts) => request<T>(EXAM, path, opts);

export async function gatewayControl(patch: Record<string, unknown>): Promise<void> {
  await fetch(`${GATEWAY}/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-control-key': CONTROL_KEY }, body: JSON.stringify(patch) });
}
export async function gatewayPay(checkoutUrl: string): Promise<void> {
  await fetch(`${GATEWAY}${checkoutUrl}`, { method: 'POST' });
}

export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;
