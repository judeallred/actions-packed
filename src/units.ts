import { readFile } from 'node:fs/promises';

/**
 * Unit names reach a shell command through the run action's `{unit}` placeholder, so they are
 * restricted to characters that cannot change the meaning of a command line.
 */
const SAFE_UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/+=-]*$/;

export function assertSafeUnitName(name: string): void {
  if (!SAFE_UNIT_NAME.test(name)) {
    throw new Error(
      `Unit name ${JSON.stringify(name)} is not allowed. Use letters, digits, and . _ : @ / + = -, starting with a letter or digit.`,
    );
  }
}

/** Splits a list given as whitespace-, comma-, or newline-separated names. */
export function parseList(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Turns a simple glob, where `*` matches any run of characters, into an anchored pattern. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

export function excludeUnits(names: readonly string[], patterns: readonly string[]): string[] {
  const matchers = patterns.map(globToRegExp);
  return names.filter((name) => !matchers.some((matcher) => matcher.test(name)));
}

/** Units are the suffixes of `package.json` scripts that start with the given prefix. */
export function unitsFromScripts(
  scripts: Readonly<Record<string, unknown>>,
  prefix: string,
): string[] {
  if (prefix.length === 0) {
    throw new Error('A script prefix is required when discovering units from package.json');
  }
  return Object.keys(scripts)
    .filter((name) => name.startsWith(prefix) && name.length > prefix.length)
    .map((name) => name.slice(prefix.length))
    .sort();
}

export async function unitsFromPackageJson(path: string, prefix: string): Promise<string[]> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('scripts' in parsed)) {
    throw new Error(`${path} has no "scripts" field`);
  }
  const { scripts } = parsed;
  if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) {
    throw new Error(`${path} has a "scripts" field that is not an object`);
  }
  return unitsFromScripts(scripts as Record<string, unknown>, prefix);
}

export interface ResolveUnitsInput {
  readonly units: string;
  readonly packageJson: string;
  readonly scriptPrefix: string;
  readonly exclude: string;
}

/** Combines the explicit list and package.json discovery, removes exclusions, and validates. */
export async function resolveUnits(input: ResolveUnitsInput): Promise<string[]> {
  const names = new Set(parseList(input.units));
  if (input.packageJson.length > 0) {
    for (const name of await unitsFromPackageJson(input.packageJson, input.scriptPrefix)) {
      names.add(name);
    }
  }
  const resolved = excludeUnits([...names], parseList(input.exclude)).sort();
  for (const name of resolved) {
    assertSafeUnitName(name);
  }
  return resolved;
}
