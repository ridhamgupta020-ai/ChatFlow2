// Auth token is kept strictly in JS/React memory (never localStorage/sessionStorage)
let inMemoryAccessToken: string | null = null;

export function setInMemoryToken(token: string | null): void {
  inMemoryAccessToken = token;
}

export function getInMemoryToken(): string | null {
  return inMemoryAccessToken;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiFetch<T = unknown>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'ChatFlow');

  if (inMemoryAccessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${inMemoryAccessToken}`);
  }
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const canRetry = method === 'GET' || method === 'HEAD';

  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      credentials: 'include',
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    if (canRetry && !init.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        res = await fetch(path, {
          ...init,
          headers,
          credentials: 'include',
        });
      } catch (retryErr) {
        if (retryErr instanceof DOMException && retryErr.name === 'AbortError') {
          throw retryErr;
        }
        throw new ApiError('Unable to reach server. Please check your connection and try again.', 0);
      }
    } else {
      throw new ApiError('Unable to reach server. Please check your connection and try again.', 0);
    }
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // ignore non-json
    }
  }

  if (!res.ok) {
    throw new ApiError(
      typeof data.error === 'string' ? data.error : `Request failed (${res.status})`,
      res.status,
    );
  }

  return data as T;
}
