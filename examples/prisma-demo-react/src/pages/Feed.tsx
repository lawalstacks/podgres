import { useState } from 'react'
import { useRealtime } from '../hooks/useRealtime'

const CHANNELS = ['global_feed', 'post_created', 'order_created', 'order_status_changed']

export default function Feed() {
  const [channel, setChannel] = useState('global_feed')
  const { events, connected, clear } = useRealtime(channel)

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold">Live Feed</h1>
          <span className={`w-2 h-2 rounded-full ${connected ? 'bg-green-500' : 'bg-red-500'}`} />
        </div>
        <button onClick={clear} className="px-3 py-1 bg-gray-800 hover:bg-gray-700 rounded text-xs transition">
          Clear
        </button>
      </div>

      <div className="flex gap-2">
        {CHANNELS.map((ch) => (
          <button key={ch} onClick={() => { setChannel(ch); clear() }}
            className={`px-3 py-1.5 rounded text-xs font-medium transition ${
              channel === ch ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-white'
            }`}>
            {ch}
          </button>
        ))}
      </div>

      <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800 max-h-[600px] overflow-y-auto">
        {events.length === 0 && (
          <p className="p-4 text-gray-600 text-sm">
            Listening on "{channel}"... Create a post or order to see events.
          </p>
        )}
        {events.map((ev, i) => (
          <div key={i} className="p-3 text-sm">
            <div className="flex items-center gap-2 mb-1">
              <span className="px-1.5 py-0.5 bg-blue-900/40 text-blue-300 rounded text-xs font-mono">
                {ev.channel}
              </span>
              <span className="text-gray-600 text-xs">
                {new Date(ev.timestamp).toLocaleTimeString()}
              </span>
            </div>
            <pre className="text-gray-300 text-xs overflow-x-auto">
              {JSON.stringify(ev.payload, null, 2)}
            </pre>
          </div>
        ))}
      </div>
    </div>
  )
}
