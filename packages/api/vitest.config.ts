import { configDefaults, defineConfig } from 'vitest/config';

// DB-backed suites share one TEST_DATABASE_URL and clean up their own rows:
// running files in parallel lets one file's cleanup race another's fixtures.
const DB_TESTS = [
  'src/**/*.db.test.ts',
  // Legacy DB-backed suites that predate the *.db.test.ts naming convention.
  'src/lib/scanRootCounts.test.ts',
  'src/lib/splitByFormat.test.ts',
  'src/routes/music/artists.test.ts',
  'src/routes/music/collection.test.ts',
  'src/routes/music/compilations.test.ts',
  'src/routes/music/gaps.test.ts',
  'src/routes/music/identifyRequest.test.ts',
  'src/routes/core/jobs.test.ts',
  'src/routes/core/jobsRetry.test.ts',
  'src/routes/core/search.test.ts',
  'src/routes/core/system.test.ts',
  'src/routes/music/tagPlans.test.ts',
  'src/routes/core/updates.test.ts',
];

export default defineConfig({
  test: {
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
