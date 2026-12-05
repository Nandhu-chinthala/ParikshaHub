import { signatureHeader } from '@parikshahub/platform';

export type GatewayStatus = 'SUCCEEDED' | 'FAILED' | 'PENDING' | 'NOT_FOUND';

export class GatewayTimeoutError extends Error {
  constructor(message = 'payment gateway timed out') {
    super(message);
    this.name = 'GatewayTimeoutError';
  }
}

/** Port to the payment gateway. The real adapter talks HTTP to the simulator; tests inject a fake. */
export interface PaymentGateway {
  createOrder(input: { orderId: string; amountPaise: number; callbackUrl: string }): Promise<{ checkoutUrl: string }>;
  getStatus(orderId: string): Promise<{ status: GatewayStatus; txnId?: string; amountPaise?: number }>;
  refund(input: { refundId: string; txnId: string; amountPaise: number }): Promise<{ gatewayRefundId: string }>;
}

/**
 * HTTP adapter. A timeout is surfaced as GatewayTimeoutError so callers can treat it as "UNKNOWN outcome"
 * (money may have been taken) - NEVER as failure.
 */
export class HttpPaymentGateway implements PaymentGateway {
  constructor(private readonly baseUrl: string, private readonly secret: string, private readonly timeoutMs: number) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
    const raw = body ? JSON.stringify(body) : '';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method, signal: ctrl.signal,
        headers: { 'content-type': 'application/json', 'x-signature': signatureHeader(this.secret, raw) },
        body: body ? raw : undefined,
      });
      const text = await res.text();
      return { status: res.status, json: (text ? JSON.parse(text) : {}) as T };
    } catch (err) {
      if ((err as Error).name === 'AbortError' || (err as { cause?: { code?: string } }).cause?.code === 'UND_ERR_CONNECT_TIMEOUT') throw new GatewayTimeoutError();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async createOrder(input: { orderId: string; amountPaise: number; callbackUrl: string }) {
    const r = await this.call<{ checkoutUrl: string }>('POST', '/orders', input);
    if (r.status >= 500) throw new GatewayTimeoutError(`gateway returned ${r.status}`); // 5xx: outcome unknown
    if (r.status >= 400) throw new Error(`gateway rejected order: ${r.status}`);
    return r.json;
  }
  async getStatus(orderId: string) {
    const r = await this.call<{ status: GatewayStatus; txnId?: string; amountPaise?: number }>('GET', `/orders/${encodeURIComponent(orderId)}`);
    if (r.status === 404) return { status: 'NOT_FOUND' as const };
    if (r.status >= 400) throw new Error(`gateway status error ${r.status}`);
    return r.json;
  }
  async refund(input: { refundId: string; txnId: string; amountPaise: number }) {
    const r = await this.call<{ gatewayRefundId: string }>('POST', '/refunds', input);
    if (r.status >= 400) throw new Error(`gateway refund error ${r.status}`);
    return r.json;
  }
}
