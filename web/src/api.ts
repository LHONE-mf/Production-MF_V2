export class RequestError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message)
  }
}

export async function request<T>(path: string, options: {
  method?: string; body?: object; csrf?: string; idempotent?: boolean; idempotencyKey?: string; signal?: AbortSignal;
  cache?: RequestCache;
} = {}): Promise<T> {
  const headers: Record<string, string> = { 'X-MF-Draft-Plan': '3' }
  if (options.body) headers['Content-Type'] = 'application/json'
  if (options.csrf) headers['X-CSRF-Token'] = options.csrf
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey
  else if (options.idempotent) headers['Idempotency-Key'] = crypto.randomUUID()
  const response = await fetch('/api/v1' + path, {
    method: options.method ?? 'GET', credentials: 'same-origin', redirect: 'error',
    headers, signal: options.signal, cache: options.cache, body: options.body ? JSON.stringify(options.body) : undefined,
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new RequestError(response.status, error?.message ?? 'Сервер отклонил запрос', error?.code)
  }
  return response.status === 204 ? undefined as T : response.json()
}
