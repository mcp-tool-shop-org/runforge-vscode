const PYTHON_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * Validate and normalize `runforge.mlRunnerModule`.
 * Falls back to `fallback` when blank/undefined; rejects invalid dotted identifiers
 * so workspace settings cannot inject Python CLI flags.
 */
export function resolveRunnerModule(
  configured: string | undefined,
  fallback: string = 'ml_runner'
): string {
  const trimmed = (configured ?? '').trim();
  if (!trimmed) {
    return fallback;
  }
  if (!PYTHON_MODULE_RE.test(trimmed)) {
    throw new Error(
      `Invalid runforge.mlRunnerModule "${trimmed}": must be a valid dotted Python module name.`
    );
  }
  return trimmed;
}
