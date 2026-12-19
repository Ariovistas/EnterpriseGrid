import { Injectable } from '@angular/core';

/** An RFC 9457 problem from the server, with the stable error code. */
export class ApiProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, any> = {},
  ) {
    super(message);
  }
}

/** Thin fetch wrapper for /api/v1. Same-origin cookie session; every change sends the CSRF header. */
@Injectable({ providedIn: 'root' })
export class Api {
  readonly base = '/api/v1';

  async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const h: Record<string, string> = { Accept: 'application/json', ...headers };
    if (method !== 'GET') h['X-EG-CSRF'] = '1';
    if (body !== undefined) h['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(this.base + path, { method, headers: h, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiProblem(0, 'offline', 'The server cannot be reached.');
    }
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      const p = type.includes('json') ? await res.json().catch(() => ({})) : {};
      throw new ApiProblem(res.status, p.error ?? 'generic', p.message ?? res.statusText, p);
    }
    if (type.includes('text/csv')) return (await res.text()) as T;
    return (await res.json()) as T;
  }

  get<T>(path: string) {
    return this.request<T>('GET', path);
  }
  post<T>(path: string, body: unknown = {}, headers?: Record<string, string>) {
    return this.request<T>('POST', path, body, headers);
  }
  put<T>(path: string, body: unknown, headers?: Record<string, string>) {
    return this.request<T>('PUT', path, body, headers);
  }
  del<T>(path: string, body?: unknown) {
    return this.request<T>('DELETE', path, body);
  }
}
