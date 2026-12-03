import * as core from '@actions/core';

export function numberInput(name: string, fallback: number, minimum = 0): number {
  const raw = core.getInput(name).trim();
  if (raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw new Error(
      `Input ${name} must be a number of at least ${minimum}, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

export function booleanInput(name: string, fallback: boolean): boolean {
  const raw = core.getInput(name).trim().toLowerCase();
  if (raw.length === 0) {
    return fallback;
  }
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  throw new Error(`Input ${name} must be true or false, got ${JSON.stringify(raw)}`);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
