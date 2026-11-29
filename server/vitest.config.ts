import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: './test/global-setup.ts',
    // одна тестовая база: файлы — по очереди
    fileParallelism: false,
  },
});
