import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { api } from '../lib/api'

export default function Search() {
  const [query, setQuery] = useState('')

  const search = useMutation({
    mutationFn: () => api.search(query),
  })

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Search</h1>

      <div className="flex gap-2">
        <input value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && query && search.mutate()}
          placeholder="Search content..."
          className="flex-1 bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
        <button onClick={() => search.mutate()} disabled={!query || search.isPending}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded text-sm font-medium transition">
          {search.isPending ? '...' : 'Search'}
        </button>
      </div>

      {search.isError && (
        <p className="text-red-400 text-sm">{(search.error as Error).message}</p>
      )}

      {search.data && (
        <div className="space-y-3">
          <p className="text-sm text-gray-500">{search.data.count} results for "{query}"</p>
          {search.data.results.map((r: any) => (
            <div key={r.id} className="bg-gray-900 border border-gray-800 rounded-lg p-3">
              <div className="flex items-center gap-2 mb-1">
                <span className="px-1.5 py-0.5 bg-gray-800 text-gray-300 rounded text-xs font-mono">{r.source}</span>
                <span className="text-gray-600 text-xs">ID: {r.sourceId}</span>
              </div>
              <p className="text-sm text-gray-300">{r.content}</p>
            </div>
          ))}
          {search.data.results.length === 0 && (
            <p className="text-gray-600 text-sm">No results. Seed the database first.</p>
          )}
        </div>
      )}
    </div>
  )
}
