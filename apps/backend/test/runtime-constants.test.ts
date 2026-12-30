import * as fs from 'fs';
import * as path from 'path';
import { NODE_LAMBDA_RUNTIME } from '../lib/lambda-helpers';
import { EMAIL_CONFLICT_LOG, PROVISIONING_DB_ERROR_LOG } from '../lib/runtime-constants';

const POST_CONFIRMATION = fs.readFileSync(path.join(__dirname, '../functions/auth/post_confirmation.py'), 'utf8');

describe('log strings the alarm filters depend on', () => {
  it('match what the Python trigger prints', () => {
    expect(POST_CONFIRMATION).toContain(PROVISIONING_DB_ERROR_LOG);
    // post_confirmation.py builds the conflict line as f"constraint={constraint}" with this constant.
    const constraint = /^EMAIL_CONSTRAINT = '([a-z_]+)'$/m.exec(POST_CONFIRMATION)?.[1];
    expect(POST_CONFIRMATION).toContain('constraint={constraint}');
    expect(EMAIL_CONFLICT_LOG).toBe(`constraint=${constraint}`);
  });
});

const REPO_ROOT = path.join(__dirname, '../../..');

/**
 * Reads a repo file as text.
 * Input: `relativePath` (string, from the repository root)
 * Returns: `string`: the file contents
 */
function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

describe('one Node major version everywhere', () => {
  const major = readRepoFile('.nvmrc').trim();

  it('is the Lambda runtime for the Node functions', () => {
    expect(NODE_LAMBDA_RUNTIME.name).toBe(`nodejs${major}.x`);
  });

  it('is the Docker image and the Vercel engine', () => {
    const images = [...readRepoFile('Dockerfile').matchAll(/^FROM node:(\d+)-alpine/gm)].map((m) => m[1]);
    expect(images).toHaveLength(3);
    expect(new Set(images)).toEqual(new Set([major]));
    expect(readRepoFile('docker-compose.yml')).toContain(`image: node:${major}-alpine`);
    expect(JSON.parse(readRepoFile('apps/frontend/package.json')).engines.node).toBe(`${major}.x`);
  });

  it('is the esbuild target of the bundled handlers', () => {
    expect(readRepoFile('apps/backend/lib/api-stack.ts')).toContain(`target: 'node${major}'`);
  });

  it('is the only runtime the stacks name', () => {
    for (const file of ['api-stack.ts', 'migration-stack.ts', 'admin-function-helpers.ts']) {
      expect(readRepoFile(`apps/backend/lib/${file}`)).not.toMatch(/Runtime\.NODEJS_\d+_X/);
    }
  });
});
