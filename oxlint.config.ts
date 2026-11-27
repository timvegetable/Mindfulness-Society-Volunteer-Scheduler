import cloudflare from '@cloudflare/oxlint-config';
import landminesRecommended from '@interfere/landmines/configs/recommended.json' with { type: 'json' };
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare, landminesRecommended],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  rules: {
    // Project rules kept off intentionally:
    // Both tsconfigs enable noUncheckedIndexedAccess: true; fixed-length tuples, regex captures, and
    // bounds-checked batch/array accesses legitimately use non-null assertions after explicit checks.
    'typescript/no-non-null-assertion': 'off',

    // Raw D1 rows, dynamic SQLite table projection (tables.ts), and signed-token claim parsers intentionally
    // accept Record<string, unknown> at the boundary and validate fields immediately via Effect Schema or guards.
    'quality/no-unsafe-dictionary-type': 'off',

    // Conflicts with explicit return-type annotations on inline object returns and mutable test-harness bindings
    // initialized to empty arrays/objects (34 of 45 sites are test state declarations).
    'quality/no-known-value-widening': 'off',

    // Narrowing assertions are used intentionally after runtime checks (Temporal.PlainDate.dayOfWeek -> Weekday,
    // Object.fromEntries -> Record<Operation, ...>, Effect Schema decoder dispatch, and D1 row projections);
    // all five typescript/no-unsafe-* rules, no-explicit-any, and quality/no-chained-type-assertions remain active.
    'typescript/no-unsafe-type-assertion': 'off',

    // operator-cleanup.test.ts invokes the CLI subprocess under test directly across three scenarios.
    'landmines/no-cold-start-in-test': ['error', { allow: { 'test/integration/operator-cleanup.test.ts': 3 } }],

    // Local Miniflare workerd D1/Queue integration suites run in parallel and exceed Vitest's 5s default.
    'landmines/no-flake-masking': ['error', { allow: { 'vitest.config.ts': 2 } }],
  },
  overrides: [
    {
      // Oxlint's type-aware backend resolves the root tsconfig.json, which excludes tsconfig.client.json files
      // and therefore does not apply noUncheckedIndexedAccess: true to them.
      files: ['src/client/**', 'test/unit/client*.test.ts', 'test/browser/**'],
      rules: {
        'typescript/no-unnecessary-type-assertion': 'off',
      },
    },
    {
      // CLI scripts report user-facing output on stdout/stderr, and Cloudflare Workers emit operational logs via console.
      files: ['scripts/**', 'src/worker/**'],
      rules: {
        'no-console': 'off',
      },
    },
    {
      // Synthetic HTTP boundaries: scheduled.test.ts stubs external whenisgood.net fetch in Node without MSW,
      // and workspace/role-workspace supply the credential-free browser preview harness for `npm run dev:browser`.
      files: ['test/integration/scheduled.test.ts', 'test/browser/workspace.ts', 'test/browser/role-workspace.ts'],
      rules: {
        'landmines/no-test-doubles': 'off',
      },
    },
  ],
});
