import * as fs from 'fs';
import * as path from 'path';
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
