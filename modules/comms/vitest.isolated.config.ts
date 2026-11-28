export default {
  test: {
    include: ['isolated/thread-v2-migration.test.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
  },
};
