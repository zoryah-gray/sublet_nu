import * as fs from 'fs';
import * as path from 'path';
import type { Context } from 'aws-lambda';

export const BACKEND = path.join(__dirname, '..');
export const FUNCTIONS = path.join(BACKEND, 'functions');
// Shared helpers, not API Lambdas.
const SHARED_DIR = path.join(FUNCTIONS, 'helpers');

/**
 * Every .ts file under a directory.
 * Input: `root` (string)
 * Returns: `string[]`: absolute paths
 */
export function tsFiles(root: string): string[] {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : tsFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

/**
 * The source files that export an API Lambda's entry point.
 * Returns: `string[]`: absolute paths
 */
export function apiLambdaFiles(): string[] {
  return tsFiles(FUNCTIONS).filter((file) => !file.startsWith(SHARED_DIR) && /export async function handler\b/.test(fs.readFileSync(file, 'utf8')));
}

/**
 * JSON.stringify replacer that writes out everything an Error holds. Plain JSON turns an Error into {}, which would hide a leak.
 * Input: `_key` (string), `value` (unknown)
 * Returns: `unknown`
 */
function expandErrors(_key: string, value: unknown): unknown {
  // The toString check also catches an Error from another realm.
  if (value instanceof Error || Object.prototype.toString.call(value) === '[object Error]') {
    const { name, message, stack, cause } = value as Error;
    return { ...(value as object), name, message, stack, cause };
  }
  return value;
}

/**
 * Captures everything console prints, objects as JSON.
 * Returns: `string[]`: one entry per call, filled as calls happen
 */
export function captureLogs(): string[] {
  const lines: string[] = [];
  for (const method of ['trace', 'debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg, expandErrors))).join(' '));
    });
  }
  return lines;
}

/**
 * The part of a Lambda context the API Lambdas read, with a full 15 s remaining.
 * Returns: `Context`
 */
export function lambdaContext(): Context {
  return { getRemainingTimeInMillis: () => 15_000 } as Context;
}
