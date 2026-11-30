export default {
  displayName: 'mcp',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  transform: {
    '^.+\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: '../../coverage/libs/mcp',
  coverageReporters: ['html', 'lcov', 'text-summary'],
  // Every source file, so a file no spec reaches lowers the number instead of vanishing from it
  // (see libs/api/custom/jest.config.ts). The spec support under src/testing is not package source.
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.spec.ts',
    '!src/**/*.test.ts',
    '!src/**/index.ts',
    '!src/**/*.d.ts',
    '!src/testing/**',
  ],
  // A ratchet just below what the package measures today (see libs/api/custom/jest.config.ts).
  coverageThreshold: {
    global: {
      statements: 93,
      branches: 87,
      functions: 93,
      lines: 95,
    },
  },
}
