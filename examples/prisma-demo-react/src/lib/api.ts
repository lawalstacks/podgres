const BASE = '/api'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error || `HTTP ${res.status}`)
  }
  return res.json()
}

export const api = {
  seed: () => request<{ users: string[]; products: number; message: string }>('/seed'),

  getPosts: () => request<any[]>('/posts'),
  createPost: (data: { title: string; content?: string; authorId: number; tags?: string[] }) =>
    request<any>('/posts', { method: 'POST', body: JSON.stringify(data) }),

  getOrders: (userId?: number) =>
    request<any[]>(`/orders${userId ? `?userId=${userId}` : ''}`),
  updateOrderStatus: (id: number, status: string) =>
    request<any>(`/orders/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),

  getUsers: () => request<any[]>('/users'),
  getProducts: () => request<any[]>('/products'),

  search: (query: string) =>
    request<{ results: any[]; count: number }>('/search', { method: 'POST', body: JSON.stringify({ query }) }),
  searchSimilar: (embedding: number[]) =>
    request<{ results: any[]; count: number }>('/search/similar', { method: 'POST', body: JSON.stringify({ embedding }) }),

  getChannels: () => request<{ channels: Record<string, number>; listening: string[] }>('/realtime/channels'),
}
