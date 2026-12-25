export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method || 'GET',
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('无法连接服务，请检查服务是否运行', 0);
  }

  if (response.status === 401 && path !== '/api/auth/login') {
    window.dispatchEvent(new CustomEvent('auth-expired'));
  }

  const contentType = response.headers.get('content-type') || '';
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    if (contentType.includes('application/json')) {
      try {
        const data = (await response.json()) as { error?: string; message?: string };
        message = data.error || data.message || message;
      } catch {
        // ignore
      }
    } else {
      const text = await response.text().catch(() => '');
      if (text) message = text.slice(0, 200);
    }
    throw new ApiError(message, response.status);
  }

  if (response.status === 204) return undefined as T;
  if (contentType.includes('application/json')) {
    return (await response.json()) as T;
  }
  return (await response.text()) as T;
}
