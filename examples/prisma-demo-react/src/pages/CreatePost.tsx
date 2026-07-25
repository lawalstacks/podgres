import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api'
import { useNavigate } from 'react-router-dom'

export default function CreatePost() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [authorId, setAuthorId] = useState<number | null>(null)
  const [tags, setTags] = useState('')

  const { data: users = [] } = useQuery({ queryKey: ['users'], queryFn: api.getUsers })

  const create = useMutation({
    mutationFn: () => api.createPost({
      title,
      content,
      authorId: authorId!,
      tags: tags ? tags.split(',').map((t) => t.trim()) : [],
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['posts'] })
      navigate('/')
    },
  })

  return (
    <div className="max-w-lg">
      <h1 className="text-2xl font-bold mb-6">Create Post</h1>
      <div className="space-y-4">
        <div>
          <label className="block text-sm text-gray-400 mb-1">Author</label>
          <select value={authorId ?? ''} onChange={(e) => setAuthorId(Number(e.target.value))}
            className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500">
            <option value="" disabled>Select author...</option>
            {users.map((u: any) => (
              <option key={u.id} value={u.id}>{u.name} ({u.email})</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-sm text-gray-400 mb-1">Content</label>
          <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={6}
            className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
        </div>
        <div>
          <label className="block text-sm text-gray-400 mb-1">Title</label>
          <input value={title} onChange={(e) => setTitle(e.target.value)}
            className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
        </div>
        <div>
            <label className="block text-sm text-gray-400 mb-1">Tags (comma-separated)</label>
            <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="postgres, realtime"
              className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm focus:outline-none focus:border-blue-500" />
        </div>
        {create.isError && (
          <p className="text-red-400 text-sm">{(create.error as Error).message}</p>
        )}
        <button onClick={() => create.mutate()} disabled={!title || !authorId || create.isPending}
          className="w-full py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded text-sm font-medium transition">
          {create.isPending ? 'Creating...' : 'Create Post'}
        </button>
      </div>
    </div>
  )
}
