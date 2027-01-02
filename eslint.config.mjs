import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'data/**', 'public/**', '*.js', '*.mjs'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}', 'tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
    },
  },
  {
    files: [
      'src/server/providers/protocol-adapters.ts',
      'src/server/providers/demo-sandbox-provider.ts',
      'src/server/orchestrator/sandbox-runner.ts',
      'src/server/storage/db-canary.ts',
      'src/server/storage/db-audit-chain.ts',
      'src/server/evals/canary-optimizer.ts',
      'src/server/routes/canary.ts',
      'src/server/routes/openapi.ts',
      'src/server/control-plane/pr-comment-copilot.ts',
      'src/server/security/rbac.ts',
      'src/web/components/OnboardingWizard.tsx',
      'src/web/components/CanaryExperimentsTab.tsx',
      'src/web/utils/ide-links.ts',
      'src/server/storage/db-replay.ts',
      'src/server/orchestrator/replay-engine.ts',
      'src/server/routes/replay.ts',
      'src/web/components/ReplayDiffDrawer.tsx',
      'src/server/storage/db-workers.ts',
      'src/server/routes/workers.ts',
      'src/server/storage/db-bandit.ts',
      'src/server/providers/bandit-router.ts',
      'src/server/routes/bandit.ts',
      'src/web/components/BanditStatsCard.tsx',
      'src/server/git/merge-train.ts',
      'src/server/memory/memory-drift-guard.ts',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['tests/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        Buffer: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        console: 'readonly',
      },
    },
  }
);
