import { useEffect, useRef, useState } from 'react'

export interface RealtimeEvent {
  channel: string
  payload: any
  timestamp: string
}

export function useRealtime(channel: string) {
  const [events, setEvents] = useState<RealtimeEvent[]>([])
  const [connected, setConnected] = useState(false)
  const sourceRef = useRef<EventSource | null>(null)

  useEffect(() => {
    if (!channel) return

    const es = new EventSource(`/api/realtime/stream?channel=${channel}`)
    sourceRef.current = es

    es.addEventListener('notification', (e) => {
      try {
        const data = JSON.parse(e.data)
        setEvents((prev) => [data, ...prev].slice(0, 50))
      } catch {}
    })

    es.onopen = () => setConnected(true)
    es.onerror = () => {
      setConnected(false)
      es.close()
    }

    return () => {
      es.close()
      sourceRef.current = null
    }
  }, [channel])

  const clear = () => setEvents([])

  return { events, connected, clear }
}
