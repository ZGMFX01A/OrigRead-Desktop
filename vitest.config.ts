import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 真实 SQLite 快照与迁移测试在 CI 并发环境下可能超过默认 5 秒。
    testTimeout: 30_000,
    exclude: [
      'tests/runtime/**',
      'chatbox-main/**',
      'node_modules/**',
      'out/**',
      'release/**',
      'test-results/**'
    ]
  }
})
