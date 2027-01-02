import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'data/**', 'public/**', '*.js', '*.mjs'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'error',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
    },
  },
  {
    // Untouched legacy pre-v4.6 files tracked for gradual cleanup (all new files default to error above)
    files: [
      'src/mcp/mcp-server.ts',
      'src/mcp/mcp-tools-core.ts',
      'src/server/control-plane/github-webhook.ts',
      'src/server/git/delivery-service.ts',
      'src/server/git/issue-autopilot.ts',
      'src/server/git/worktree-diff.ts',
      'src/server/mcp/external-mcp-registry.ts',
      'src/server/providers/claude-code.ts',
      'src/server/providers/codex.ts',
      'src/server/providers/gemini-web.ts',
      'src/server/routes/ops.ts',
      'src/server/routes/sessions-visual-pr.ts',
      'src/server/storage/migrate-legacy.ts',
      'src/web/api/client.ts',
      'src/web/components/SettingsModal.tsx',
      'src/web/components/inspector/InspectorAgentsTab.tsx',
      'src/web/store/useAppStore.ts',
      'src/web/views/MonitorView.tsx',
    ],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off',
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
