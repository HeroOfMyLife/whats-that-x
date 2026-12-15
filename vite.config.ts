import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // The API key stays on the Node server; the browser only talks to /api.
  server: { port: 5174, strictPort: true, proxy: { '/api': 'http://localhost:8787' } },
})
