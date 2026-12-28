import { execFileSync } from 'child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';

const MIGRATIONS_DIR = path.join(__dirname, '../../db/migrations');

/**
 * The SQL a migration's up or down passes to pgm.sql, so DB tests run the real
 * migration text instead of a copy. Runs in a child Node process because Jest
 * (ts-jest, CommonJS) can't import the .mjs migration directly.
 * Input: `file` (string), `direction` ('up' | 'down')
 * Returns: `string`: the concatenated SQL
 */
export function migrationSql(file: string, direction: 'up' | 'down'): string {
  const script = `
    const migration = await import(process.argv[1]);
    let sql = '';
    migration[process.argv[2]]({ sql: (text) => { sql += text; } });
    process.stdout.write(sql);`;
  const url = pathToFileURL(path.join(MIGRATIONS_DIR, file)).href;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, url, direction], { encoding: 'utf8' });
}
