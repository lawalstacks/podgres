import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

export default function Dashboard() {
  const qc = useQueryClient()
  const { data: posts = [], isLoading: postsLoading } = useQuery({ queryKey: ['posts'], queryFn: api.getPosts })
  const { data: products = [], isLoading: productsLoading } = useQuery({ queryKey: ['products'], queryFn: api.getProducts })
  const { data: orders = [], isLoading: ordersLoading } = useQuery({ queryKey: ['orders'], queryFn: () => api.getOrders() })

  const seed = useMutation({
    mutationFn: api.seed,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts'] })
      qc.invalidateQueries({ queryKey: ['products'] })
      qc.invalidateQueries({ queryKey: ['orders'] })
    },
  })

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Dashboard</h1>
        <button onClick={() => seed.mutate()} disabled={seed.isPending}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded text-sm font-medium transition">
          {seed.isPending ? 'Seeding...' : 'Seed Database'}
        </button>
      </div>
      {seed.isSuccess && (
        <div className="p-3 bg-green-900/30 border border-green-800 rounded text-green-300 text-sm">
          {seed.data.message} — {seed.data.users.length} users, {seed.data.products} products
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <StatCard label="Posts" value={posts.length} loading={postsLoading} />
        <StatCard label="Products" value={products.length} loading={productsLoading} />
        <StatCard label="Orders" value={orders.length} loading={ordersLoading} />
        <StatCard label="Channels" value="—" />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <h2 className="font-semibold mb-3 text-gray-200">Recent Posts</h2>
          {postsLoading ? <p className="text-gray-500 text-sm">Loading...</p> : (
            <div className="space-y-2">
              {posts.slice(0, 5).map((p: any) => (
                <div key={p.id} className="flex items-center justify-between text-sm">
                  <span className="text-gray-300">{p.title}</span>
                  <span className="text-gray-600 text-xs">{p.author?.name}</span>
                </div>
              ))}
              {posts.length === 0 && <p className="text-gray-600 text-sm">No posts yet. Seed the database.</p>}
            </div>
          )}
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <h2 className="font-semibold mb-3 text-gray-200">Products</h2>
          {productsLoading ? <p className="text-gray-500 text-sm">Loading...</p> : (
            <div className="space-y-2">
              {products.slice(0, 5).map((p: any) => (
                <div key={p.id} className="flex items-center justify-between text-sm">
                  <span className="text-gray-300">{p.name}</span>
                  <span className="text-green-400 font-mono">${Number(p.price).toFixed(2)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
          <h2 className="font-semibold mb-3 text-gray-200">Recent Orders</h2>
          {ordersLoading ? <p className="text-gray-500 text-sm">Loading...</p> : (
            <div className="space-y-2">
              {orders.slice(0, 5).map((o: any) => (
                <div key={o.id} className="flex items-center justify-between text-sm">
                  <span className="text-gray-300">#{o.id}</span>
                  <span className={`text-xs px-2 py-0.5 rounded ${
                    o.status === 'DELIVERED' ? 'bg-green-900/50 text-green-300' :
                    o.status === 'SHIPPED' ? 'bg-blue-900/50 text-blue-300' :
                    o.status === 'CANCELLED' ? 'bg-red-900/50 text-red-300' :
                    'bg-yellow-900/50 text-yellow-300'
                  }`}>{o.status}</span>
                </div>
              ))}
              {orders.length === 0 && <p className="text-gray-600 text-sm">No orders yet.</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function StatCard({ label, value, loading }: { label: string; value: any; loading?: boolean }) {
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
      <p className="text-gray-500 text-xs uppercase tracking-wide">{label}</p>
      <p className="text-2xl font-bold mt-1">{loading ? '...' : value}</p>
    </div>
  )
}
