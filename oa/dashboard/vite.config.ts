import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { missingEnglish } from './missingEnglish'

export default defineConfig({
  base: './',
  plugins: [missingEnglish(), react(), tailwindcss()],
  build: { rollupOptions: { input: {
    main: fileURLToPath(new URL('./index.html', import.meta.url)),
  } } },
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: { host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: { '/workspace/api': { target: 'http://127.0.0.1:8001', changeOrigin: false },
      '/api': { target: 'http://127.0.0.1:8000', changeOrigin: true } } },
})
