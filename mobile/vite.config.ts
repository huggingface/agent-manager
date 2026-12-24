import { defineConfig } from 'vite'

export default defineConfig({
  define: { HF_OAUTH_CLIENT_ID: JSON.stringify(process.env.HF_OAUTH_CLIENT_ID || '') },
})
