import { configDefaults, defineConfig } from 'vitest/config';

// DB-backed suites share one TEST_DATABASE_URL and clean up their own rows:
// running files in parallel lets one file's cleanup race another's fixtures.
const DB_TESTS = [
  'src/**/*.db.test.ts',
  // Legacy DB-backed suites that predate the *.db.test.ts naming convention.
  'src/lib/scanRootCounts.test.ts',
  'src/lib/splitByFormat.test.ts',
  'src/routes/artists.test.ts',
  'src/routes/collection.test.ts',
  'src/routes/compilations.test.ts',
  'src/routes/gaps.test.ts',
  'src/routes/identifyRequest.test.ts',
  'src/routes/jobs.test.ts',
  'src/routes/jobsRetry.test.ts',
  'src/routes/search.test.ts',
  'src/routes/system.test.ts',
  'src/routes/tagPlans.test.ts',
  'src/routes/updates.test.ts',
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
