// Makes Powertools Logger write through the global console, so tests can capture it (test/lambda-test-helpers.ts).
process.env.POWERTOOLS_DEV = 'true';

module.exports = {
  testEnvironment: 'node',
  // Jest applies this to hooks as well as tests. 5 s (the default) timed out when parallel
  // workers shared one local Postgres; 15 s is the default plus 10 s.
  testTimeout: 15000,
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest'
  },
  setupFilesAfterEnv: ['aws-cdk-lib/testhelpers/jest-autoclean'],
};
