import { Routes, Route, NavLink } from 'react-router-dom'
import Dashboard from './pages/Dashboard'
import CreatePost from './pages/CreatePost'
import Feed from './pages/Feed'
import Orders from './pages/Orders'
import Search from './pages/Search'

export default function App() {
  const link = ({ isActive }: { isActive: boolean }) =>
    `px-3 py-2 rounded text-sm font-medium transition-colors ${
      isActive ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white hover:bg-gray-800'
    }`

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100">
      <nav className="border-b border-gray-800 bg-gray-900/80 backdrop-blur sticky top-0 z-50">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center gap-6">
          <span className="font-bold text-blue-400">Podgres Demo</span>
          <div className="flex gap-1">
            <NavLink to="/" className={link} end>Dashboard</NavLink>
            <NavLink to="/create" className={link}>Create Post</NavLink>
            <NavLink to="/feed" className={link}>Live Feed</NavLink>
            <NavLink to="/orders" className={link}>Orders</NavLink>
            <NavLink to="/search" className={link}>Search</NavLink>
          </div>
        </div>
      </nav>
      <main className="max-w-6xl mx-auto px-4 py-8">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/create" element={<CreatePost />} />
          <Route path="/feed" element={<Feed />} />
          <Route path="/orders" element={<Orders />} />
          <Route path="/search" element={<Search />} />
        </Routes>
      </main>
    </div>
  )
}
