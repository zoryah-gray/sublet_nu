/**
 * Captures everything Logger and console print. Needs POWERTOOLS_DEV=true (jest.config.js), which makes Logger write through the global console.
 * Returns: `string[]`: one entry per printed line, filled as calls happen
 */
export function captureLogs(): string[] {
  const lines: string[] = [];
  for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  return lines;
}
