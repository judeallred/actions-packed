import { describe, expect, it } from 'vitest';
import {
  collectSamples,
  parseSeed,
  parseTimingRecord,
  percentile,
  resolveEstimates,
  type TimingRecord,
} from '../src/timings.js';

const record = (units: TimingRecord['units']): TimingRecord => ({
  version: 1,
  pool: 'default',
  group: '1',
  units,
});

describe('parseTimingRecord', () => {
  it('round-trips a valid record', () => {
    const value = record([{ name: 'a', seconds: 12.5, outcome: 'success' }]);
    expect(parseTimingRecord(JSON.stringify(value))).toEqual(value);
  });

  it.each([
    ['not an object', '42'],
    ['wrong version', JSON.stringify({ version: 2, pool: 'p', group: 'g', units: [] })],
    ['missing pool', JSON.stringify({ version: 1, group: 'g', units: [] })],
    [
      'bad unit',
      JSON.stringify({
        version: 1,
        pool: 'p',
        group: 'g',
        units: [{ name: 'a', seconds: -1, outcome: 'success' }],
      }),
    ],
    [
      'bad outcome',
      JSON.stringify({
        version: 1,
        pool: 'p',
        group: 'g',
        units: [{ name: 'a', seconds: 1, outcome: 'maybe' }],
      }),
    ],
  ])('rejects %s', (_label, text) => {
    expect(() => parseTimingRecord(text)).toThrow();
  });
});

describe('collectSamples', () => {
  it('keeps successful runs and skips failures, which may have stopped early', () => {
    const samples = collectSamples([
      record([
        { name: 'a', seconds: 10, outcome: 'success' },
        { name: 'b', seconds: 3, outcome: 'failure' },
      ]),
      record([{ name: 'a', seconds: 14, outcome: 'success' }]),
    ]);
    expect(samples.get('a')).toEqual([10, 14]);
    expect(samples.has('b')).toBe(false);
  });
});

describe('percentile', () => {
  it('uses nearest rank', () => {
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 75)).toBe(30);
    expect(percentile([10, 20, 30, 40], 100)).toBe(40);
    expect(percentile([7], 0)).toBe(7);
  });

  it('rejects empty input and out-of-range percentiles', () => {
    expect(() => percentile([], 50)).toThrow();
    expect(() => percentile([1], 101)).toThrow();
  });
});

describe('parseSeed', () => {
  it('reads unit names to seconds', () => {
    expect(parseSeed('{"a": 12, "b": 3.5}')).toEqual(
      new Map([
        ['a', 12],
        ['b', 3.5],
      ]),
    );
  });

  it('rejects anything else', () => {
    expect(() => parseSeed('[1]')).toThrow();
    expect(() => parseSeed('{"a": "slow"}')).toThrow();
  });
});

describe('resolveEstimates', () => {
  it('prefers history, then the seed, then the default', () => {
    const estimates = resolveEstimates(
      ['a', 'b', 'c'],
      new Map([['a', [10, 20, 30, 40]]]),
      new Map([['b', 55]]),
      { percentile: 75, defaultSeconds: 90 },
    );
    expect(estimates).toEqual([
      { name: 'a', seconds: 30, source: 'history', samples: 4 },
      { name: 'b', seconds: 55, source: 'seed', samples: 0 },
      { name: 'c', seconds: 90, source: 'default', samples: 0 },
    ]);
  });
});
