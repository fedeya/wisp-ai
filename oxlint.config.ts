import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

// @effect/vitest registers tests as `it.effect(...)`, `it.live(...)` and their
// modifiers. Test-block rules only know plain `it`/`test`, so list every form
// that takes a test body; `layer(...)` and `it.layer(...)` take suite bodies.
const effectTestModifiers = ['', '.skip', '.only', '.fails', '.skipIf', '.runIf', '.each', '.prop'];
const effectTestBlockFunctions = [
  ...['it.effect', 'it.live'].flatMap((tester) =>
    effectTestModifiers.map((modifier) => `${tester}${modifier}`),
  ),
  'it.prop',
];

/** Apps that only reach the server through its HTTP API. */
const serverBoundary = { group: ['@wisp/server', '@wisp/server/*'] };

// Folders with no zod, Hono or Node I/O imports must stay that way: Effect
// Schema, HttpApi, FileSystem, ChildProcess and HttpClient replace them.
const effectEquivalentMessage =
  'Use the Effect equivalent instead; see .agents/skills/effect-ts/SKILL.md.';
const effectRestrictedImports = {
  paths: [
    'zod',
    'hono',
    'fs',
    'node:fs',
    'child_process',
    'node:child_process',
    'http',
    'node:http',
    'https',
    'node:https',
  ].map((name) => ({ name, message: effectEquivalentMessage })),
  patterns: [
    {
      group: ['zod/*', 'hono/*', '@hono/*', 'fs/*', 'node:fs/*'],
      message: effectEquivalentMessage,
    },
  ],
};

// Every way to run an Effect from outside one; desktop components use none.
const effectRuns = [
  'runCallback',
  'runCallbackWith',
  'runFork',
  'runForkWith',
  'runPromise',
  'runPromiseExit',
  'runPromiseExitWith',
  'runPromiseWith',
  'runSync',
  'runSyncExit',
  'runSyncExitWith',
  'runSyncWith',
];
const desktopRunMessage =
  "Hand the Effect to the desktop store's runtime with useDesktopRun; see .agents/skills/effect-ts/SKILL.md.";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    '**/.next/**',
    '**/.vercel/**',
    'runtime/**',
    'dist/**',
    '**/.eve/**',
    '**/src-tauri/**',
    '**/dist/**',
    '**/.output/**',
  ],
  categories: {
    correctness: 'error',
  },
  rules: {
    curly: ['error', 'multi-line'],
    // AGENTS.md asks for module namespace imports at composition points
    // (`Capabilities.layerFromFile(...)`) and Effect modules are imported the
    // same way, so this preset rule only fights the codebase's style.
    'import/no-namespace': 'off',
    'no-var': 'error',
    // Types the compiler cannot check: every `as` (but `as const`), `!`, `any`
    // and what flows from an `any`. Type, narrow or decode the value instead.
    'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
    'typescript/no-explicit-any': 'error',
    'typescript/no-non-null-assertion': 'error',
    'typescript/no-unsafe-argument': 'error',
    'typescript/no-unsafe-assignment': 'error',
    'typescript/no-unsafe-call': 'error',
    'typescript/no-unsafe-member-access': 'error',
    'typescript/no-unsafe-return': 'error',
    'typescript/no-unsafe-type-assertion': 'error',
    // Preset rules from the lint baseline whose findings are all fixed.
    'no-empty': 'error',
    'quality/no-chained-type-assertions': 'error',
    'typescript/no-unnecessary-type-assertion': 'error',
    'typescript/use-unknown-in-catch-callback-variable': 'error',
    'unicorn/catch-error-name': 'error',
    'vitest/no-standalone-expect': [
      'error',
      { additionalTestBlockFunctions: effectTestBlockFunctions },
    ],
  },
  overrides: [
    {
      files: ['apps/agent/**', 'apps/desktop/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [serverBoundary],
          },
        ],
      },
    },
    {
      files: ['packages/protocol/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: effectRestrictedImports.paths,
            patterns: [
              ...effectRestrictedImports.patterns,
              {
                group: [
                  '@wisp/server',
                  '@wisp/server/*',
                  '@wisp/agent',
                  '@wisp/agent/*',
                  '@wisp/desktop',
                  '@wisp/desktop/*',
                ],
              },
            ],
          },
        ],
      },
    },
    {
      // An override replaces the rule's options, so these folders inside
      // apps/agent and apps/desktop repeat the server boundary.
      files: [
        'apps/agent/src/*',
        'apps/agent/src/config/**',
        'apps/agent/src/contract/**',
        'apps/agent/src/execution/**',
        'apps/agent/src/integrations/mcp/**',
        'apps/agent/src/models/**',
        'apps/agent/src/session/**',
        'apps/agent/src/tools/**',
        'apps/agent/src/wisp/**',
        'apps/desktop/src/*',
        'apps/desktop/src/components/**',
        'apps/desktop/src/routes/**',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: effectRestrictedImports.paths,
            patterns: [...effectRestrictedImports.patterns, serverBoundary],
          },
        ],
      },
    },
    {
      // Desktop components hand their Effects to the desktop store's runtime
      // (useDesktopRun) instead of running them: only the stores own a
      // ManagedRuntime. The Updates and updater window stores are the two that
      // live beside their components. An override replaces the rule's options,
      // so this repeats the restrictions above.
      files: ['apps/desktop/src/components/**', 'apps/desktop/src/routes/**'],
      excludeFiles: [
        'apps/desktop/src/components/updates/Updates/updates-store.ts',
        'apps/desktop/src/components/updates/UpdaterWindow/updater-store.ts',
        '**/*.test.{ts,tsx}',
      ],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [
              ...effectRestrictedImports.paths,
              { name: 'effect', importNames: ['ManagedRuntime'], message: desktopRunMessage },
              { name: 'effect/ManagedRuntime', message: desktopRunMessage },
            ],
            patterns: [...effectRestrictedImports.patterns, serverBoundary],
          },
        ],
        'no-restricted-properties': [
          'error',
          ...effectRuns.map((property) => ({
            object: 'Effect',
            property,
            message: desktopRunMessage,
          })),
        ],
      },
    },
    {
      files: [
        // The server's only node:http imports are NodeHttpServer's listeners
        // (auth/callback-server.ts, evals/bridge.ts, http/loopback.ts), each
        // with an inline disable and its reason.
        'apps/server/src/**',
        'packages/game-data/src/**',
        'packages/releases/src/**',
        'packages/wow-bridge/src/**',
        // engine/entry.mjs runs inside the packaged engine, without Effect.
        'scripts/**/*.ts',
      ],
      rules: {
        'no-restricted-imports': ['error', effectRestrictedImports],
      },
    },
    {
      // Migration baseline: preset rules Wisp does not pass yet. They warn, so
      // new code sees them without failing lint, and tests/lint-baseline.json
      // holds their findings per workspace: tests/lint-baseline.test.ts fails
      // when a count rises. Each becomes an error once its findings are fixed,
      // or is turned off with a reason.
      files: ['**/*'],
      rules: {
        '@nkzw/no-instanceof': 'warn',
        'array-callback-return': 'warn',
        'import/consistent-type-specifier-style': 'warn',
        'jsx-a11y/control-has-associated-label': 'warn',
        'jsx-a11y/label-has-associated-control': 'warn',
        'jsx-a11y/no-noninteractive-tabindex': 'warn',
        'jsx-a11y/prefer-tag-over-role': 'warn',
        'no-console': 'warn',
        'no-promise-executor-return': 'warn',
        'object-shorthand': 'warn',
        'quality/no-array-filter-map': 'warn',
        'quality/no-conditional-empty-object-spread': 'warn',
        'quality/no-known-value-widening': 'warn',
        'quality/no-object-parameters': 'warn',
        'quality/no-reflect-apply': 'warn',
        'quality/no-unknown-returns': 'warn',
        'quality/no-unsafe-dictionary-type': 'warn',
        'react/button-has-type': 'warn',
        'react/exhaustive-deps': 'warn',
        'react/set-state-in-effect': 'warn',
        'typescript/array-type': 'warn',
        'typescript/await-thenable': 'warn',
        'typescript/consistent-type-imports': 'warn',
        'typescript/no-base-to-string': 'warn',
        'typescript/no-floating-promises': 'warn',
        'typescript/no-meaningless-void-operator': 'warn',
        'typescript/no-misused-promises': 'warn',
        'typescript/no-misused-spread': 'warn',
        'typescript/require-array-sort-compare': 'warn',
        'typescript/switch-exhaustiveness-check': 'warn',
        'typescript/unbound-method': 'warn',
        'unicorn/consistent-function-scoping': 'warn',
        'unicorn/no-array-fill-with-reference-type': 'warn',
        'unicorn/no-hex-escape': 'warn',
        'unicorn/no-useless-promise-resolve-reject': 'warn',
        'unicorn/numeric-separators-style': 'warn',
        'unicorn/prefer-dom-node-append': 'warn',
        'unicorn/prefer-number-properties': 'warn',
        'unicorn/prefer-set-has': 'warn',
        'unicorn/prefer-single-call': 'warn',
        'unicorn/prefer-string-raw': 'warn',
        'unicorn/prefer-string-replace-all': 'warn',
        'unicorn/prefer-structured-clone': 'warn',
        'vitest/expect-expect': [
          'warn',
          { additionalTestBlockFunctions: effectTestBlockFunctions },
        ],
        'vitest/no-conditional-expect': 'warn',
        'vitest/require-mock-type-parameters': 'warn',
        'vitest/require-to-throw-message': 'warn',
        'vitest/valid-expect': 'warn',
        'vitest/valid-title': 'warn',
      },
    },
  ],
});
