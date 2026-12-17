import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyExclusions,
  assertSafeUnitName,
  excludeUnits,
  parseList,
  resolveUnits,
  unitsFromScripts,
} from '../src/units.js';

describe('parseList', () => {
  it('splits on whitespace, commas, and newlines', () => {
    expect(parseList(' a b,c\n d ,, ')).toEqual(['a', 'b', 'c', 'd']);
    expect(parseList('')).toEqual([]);
  });
});

describe('assertSafeUnitName', () => {
  it.each(['offer', 'vault-coin-management:xch', 'pkg/name', 'a.b_c+d=e@1'])(
    'accepts %s',
    (name) => {
      expect(() => assertSafeUnitName(name)).not.toThrow();
    },
  );

  it.each(['', '-flag', 'a b', 'a;rm -rf /', '$(whoami)', 'a`b`', "a'b", 'a|b', 'a&b'])(
    'rejects %j',
    (name) => {
      expect(() => assertSafeUnitName(name)).toThrow();
    },
  );
});

describe('excludeUnits', () => {
  it('matches exact names and * globs', () => {
    expect(
      excludeUnits(
        ['airdrop', 'airdrop:a', 'offer', 'snapshot-producer'],
        ['airdrop*', 'snapshot-*'],
      ),
    ).toEqual(['offer']);
  });

  it('names what each pattern removed and the patterns that removed nothing', () => {
    expect(
      applyExclusions(
        ['shard:a', 'shard:b', 'shard:c', 'offer'],
        ['shard:*', 'old-unit', 'shard:a'],
      ),
    ).toEqual({
      kept: ['offer'],
      excluded: ['shard:a', 'shard:b', 'shard:c'],
      unmatched: ['old-unit'],
    });
  });

  it('treats other glob characters literally', () => {
    expect(excludeUnits(['a.b', 'axb'], ['a.b'])).toEqual(['axb']);
  });
});

describe('unitsFromScripts', () => {
  it('takes the suffix of each script that starts with the prefix', () => {
    const scripts = {
      'test:integration': 'run all',
      'test:integration:offer': 'x',
      'test:integration:vault-mint': 'y',
      'test:unit': 'z',
    };
    expect(unitsFromScripts(scripts, 'test:integration:')).toEqual(['offer', 'vault-mint']);
  });

  it('requires a prefix', () => {
    expect(() => unitsFromScripts({}, '')).toThrow();
  });
});

describe('resolveUnits', () => {
  it('merges the list with package.json discovery, then applies exclusions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const file = join(directory, 'package.json');
    await writeFile(
      file,
      JSON.stringify({ scripts: { 'it:a': '', 'it:b': '', 'it:skip-me': '' } }),
    );
    expect(
      await resolveUnits({
        units: 'extra a',
        packageJson: file,
        scriptPrefix: 'it:',
        exclude: 'skip-*',
      }),
    ).toEqual({
      units: ['a', 'b', 'extra'],
      excluded: ['skip-me'],
      unsafeExcluded: [],
      unmatchedExcludes: [],
    });
  });

  it('reports exclude patterns that match nothing', async () => {
    expect(
      await resolveUnits({ units: 'a b', packageJson: '', scriptPrefix: '', exclude: 'b gone*' }),
    ).toEqual({ units: ['a'], excluded: ['b'], unsafeExcluded: [], unmatchedExcludes: ['gone*'] });
  });

  it('keeps an excluded name that could never be a unit out of the excluded list', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const file = join(directory, 'package.json');
    await writeFile(file, JSON.stringify({ scripts: { 'it:a': '', 'it:old one|x': '' } }));
    expect(
      await resolveUnits({ units: '', packageJson: file, scriptPrefix: 'it:', exclude: 'old*' }),
    ).toEqual({
      units: ['a'],
      excluded: [],
      unsafeExcluded: ['old one|x'],
      unmatchedExcludes: [],
    });
  });

  it('rejects an unsafe discovered name', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'actions-packed-test-'));
    const file = join(directory, 'package.json');
    await writeFile(file, JSON.stringify({ scripts: { 'it:$(id)': '' } }));
    await expect(
      resolveUnits({ units: '', packageJson: file, scriptPrefix: 'it:', exclude: '' }),
    ).rejects.toThrow();
  });
});
