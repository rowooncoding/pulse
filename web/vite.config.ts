import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 채팅 화면: web/dist로 빌드하고 ai-status serve가 그대로 내보낸다
export default defineConfig({
  base: '/',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 800 },
});
