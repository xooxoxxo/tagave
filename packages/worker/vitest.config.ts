import { configDefaults, defineConfig } from 'vitest/config';

// DB-backed suites share one TEST_DATABASE_URL and clean up their own rows:
// running files in parallel lets one file's cleanup race another's fixtures.
const DB_TESTS = [
  'src/**/*.db.test.ts',
  // Legacy DB-backed suites that predate the *.db.test.ts naming convention.
  'src/jobs/enrich/artistRefresh.test.ts',
  'src/jobs/files/gapsRecompute.test.ts',
  'src/jobs/files/gapTasks.test.ts',
  'src/jobs/tags/tagsApply.test.ts',
  'src/jobs/tags/tagsPreview.test.ts',
  'src/jobs/tags/tagsRevert.test.ts',
  'src/lib/playerScan.test.ts',
  'src/lib/walk.test.ts',
];

export default defineConfig({
  test: {
    // Vitest 4+ no longer skips dist/ by default; tsc emits compiled tests there.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          globals: true,
          fileParallelism: true,
          include: ['src/**/*.test.ts'],
          exclude: [...configDefaults.exclude, '**/dist/**', ...DB_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: 'db',
          environment: 'node',
          globals: true,
          fileParallelism: false,
          include: DB_TESTS,
          exclude: [...configDefaults.exclude, '**/dist/**'],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
