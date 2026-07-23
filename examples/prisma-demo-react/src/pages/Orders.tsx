import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'

const STATUS_COLORS: Record<string, string> = {
  PENDING: 'bg-yellow-900/40 text-yellow-300',
  CONFIRMED: 'bg-blue-900/40 text-blue-300',
  SHIPPED: 'bg-purple-900/40 text-purple-300',
  DELIVERED: 'bg-green-900/40 text-green-300',
  CANCELLED: 'bg-red-900/40 text-red-300',
  REFUNDED: 'bg-gray-800 text-gray-400',
}

const TRANSITIONS: Record<string, string[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['SHIPPED', 'CANCELLED'],
  SHIPPED: ['DELIVERED'],
  DELIVERED: ['REFUNDED'],
}

export default function Orders() {
  const qc = useQueryClient()
  const { data: orders = [], isLoading } = useQuery({ queryKey: ['orders'], queryFn: () => api.getOrders() })

  const updateStatus = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) => api.updateOrderStatus(id, status),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['orders'] }),
  })

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Orders</h1>

      {isLoading ? <p className="text-gray-500">Loading...</p> : (
        <div className="space-y-3">
          {orders.map((order: any) => (
            <div key={order.id} className="bg-gray-900 border border-gray-800 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <div>
                  <span className="font-mono text-sm text-gray-300">{order.orderNumber}</span>
                  <span className="text-gray-600 mx-2">·</span>
                  <span className="text-sm text-gray-400">{order.user?.name}</span>
                </div>
                <span className={`px-2 py-0.5 rounded text-xs font-medium ${STATUS_COLORS[order.status] || ''}`}>
                  {order.status}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-green-400 font-mono text-sm">${Number(order.totalAmount).toFixed(2)}</span>
                <div className="flex gap-1">
                  {(TRANSITIONS[order.status] || []).map((next) => (
                    <button key={next} onClick={() => updateStatus.mutate({ id: order.id, status: next })}
                      disabled={updateStatus.isPending}
                      className="px-2 py-1 bg-gray-800 hover:bg-gray-700 disabled:opacity-50 rounded text-xs transition">
                      {next}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ))}
          {orders.length === 0 && <p className="text-gray-600 text-sm">No orders yet.</p>}
        </div>
      )}
    </div>
  )
}
