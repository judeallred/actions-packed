import { describe, expect, it } from 'vitest';
import {
  median,
  overheadSamples,
  parseSeed,
  parseTimingRecord,
  type RunRecord,
  runSamples,
  type TimingRecord,
} from '../src/timings.js';

const record = (units: TimingRecord['units'], runner?: string): TimingRecord => ({
  version: 1,
  pool: 'default',
  group: '1',
  units,
  ...(runner ? { runner } : {}),
});

describe('parseTimingRecord', () => {
  it('round-trips a valid record, with or without a runner', () => {
    const plain = record([{ name: 'a', seconds: 12.5, outcome: 'success' }]);
    expect(parseTimingRecord(JSON.stringify(plain))).toEqual(plain);
    const withRunner = record([{ name: 'a', seconds: 1, outcome: 'success' }], 'runner-7');
    expect(parseTimingRecord(JSON.stringify(withRunner))).toEqual(withRunner);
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
    ['bad runner', JSON.stringify({ version: 1, pool: 'p', group: 'g', units: [], runner: 7 })],
    ['bad attempt', JSON.stringify({ version: 1, pool: 'p', group: 'g', units: [], attempt: 0 })],
    ['bad job', JSON.stringify({ version: 1, pool: 'p', group: 'g', units: [], job: 1 })],
    ['bad skipped', JSON.stringify({ version: 1, pool: 'p', group: 'g', units: [], skipped: [1] })],
    [
      'bad timedOut',
      JSON.stringify({
        version: 1,
        pool: 'p',
        group: 'g',
        units: [{ name: 'a', seconds: 1, outcome: 'failure', timedOut: 'yes' }],
      }),
    ],
  ])('rejects %s', (_label, text) => {
    expect(() => parseTimingRecord(text)).toThrow();
  });

  it('round-trips the attempt, the job, and a unit stopped by the time budget', () => {
    const full: TimingRecord = {
      ...record([{ name: 'a', seconds: 30, outcome: 'failure', timedOut: true }], 'runner-1'),
      attempt: 2,
      job: 'test',
      skipped: ['b', 'c'],
    };
    expect(parseTimingRecord(JSON.stringify(full))).toEqual(full);
  });

  it('reads a record written before attempt, job, and timedOut existed', () => {
    const old =
      '{"version":1,"pool":"p","group":"01","units":[{"name":"a","seconds":4,"outcome":"failure"}]}';
    expect(parseTimingRecord(old)).toEqual({
      version: 1,
      pool: 'p',
      group: '01',
      units: [{ name: 'a', seconds: 4, outcome: 'failure' }],
    });
  });

  it('drops fields it does not know, so a later release can add more', () => {
    const text = JSON.stringify({
      version: 1,
      pool: 'p',
      group: 'g',
      units: [{ name: 'a', seconds: 1, outcome: 'success', later: 1, timedOut: false }],
      later: 'x',
    });
    expect(parseTimingRecord(text)).toEqual({
      version: 1,
      pool: 'p',
      group: 'g',
      units: [{ name: 'a', seconds: 1, outcome: 'success' }],
    });
  });
});

/**
 * The record check from 3.0.0, frozen. A plan step pinned to an older 3.x release reads records
 * that newer run steps write, so what run mode writes must keep passing it.
 */
function acceptedBy300(text: string): boolean {
  const value = JSON.parse(text) as Record<string, unknown>;
  const isUnit = (unit: unknown) => {
    if (typeof unit !== 'object' || unit === null) {
      return false;
    }
    const c = unit as Record<string, unknown>;
    return (
      typeof c.name === 'string' &&
      typeof c.seconds === 'number' &&
      Number.isFinite(c.seconds) &&
      c.seconds >= 0 &&
      (c.outcome === 'success' || c.outcome === 'failure')
    );
  };
  return (
    value.version === 1 &&
    typeof value.pool === 'string' &&
    typeof value.group === 'string' &&
    Array.isArray(value.units) &&
    value.units.every(isUnit) &&
    (value.runner === undefined || typeof value.runner === 'string')
  );
}

describe('compatibility with older 3.x plan steps', () => {
  it('writes records that 3.0.0 still accepts, including a unit stopped by the budget', () => {
    const newest: TimingRecord = {
      ...record(
        [
          { name: 'a', seconds: 10, outcome: 'success' },
          { name: 'b', seconds: 30, outcome: 'failure', timedOut: true },
        ],
        'runner-1',
      ),
      attempt: 3,
      job: 'test',
      skipped: ['c', 'd'],
    };
    expect(acceptedBy300(JSON.stringify(newest))).toBe(true);
  });
});

describe('runSamples', () => {
  it('groups successful times by run, oldest first, and skips failures', () => {
    const records: RunRecord[] = [
      { runId: 20, record: record([{ name: 'a', seconds: 14, outcome: 'success' }]) },
      {
        runId: 10,
        record: record([
          { name: 'a', seconds: 10, outcome: 'success' },
          { name: 'b', seconds: 3, outcome: 'failure' },
        ]),
      },
      { runId: 10, record: record([{ name: 'c', seconds: 5, outcome: 'success' }]) },
    ];
    expect(runSamples(records)).toEqual([
      new Map([
        ['a', 10],
        ['c', 5],
      ]),
      new Map([['a', 14]]),
    ]);
  });
});

describe('overheadSamples', () => {
  it('subtracts unit time from the matching job, matched by runner', () => {
    const records: RunRecord[] = [
      {
        runId: 1,
        record: record(
          [
            { name: 'a', seconds: 50, outcome: 'success' },
            { name: 'b', seconds: 30, outcome: 'success' },
          ],
          'r1',
        ),
      },
      { runId: 1, record: record([{ name: 'c', seconds: 40, outcome: 'success' }], 'r2') },
      { runId: 2, record: record([{ name: 'd', seconds: 40, outcome: 'success' }]) },
    ];
    const jobs = new Map([
      [
        1,
        [
          { runner: 'r1', seconds: 105 },
          { runner: 'r2', seconds: 61 },
        ],
      ],
    ]);
    expect(overheadSamples(records, jobs)).toEqual([25, 21]);
  });

  it('ignores a job shorter than its recorded work, which cannot be right', () => {
    const records: RunRecord[] = [
      { runId: 1, record: record([{ name: 'a', seconds: 50, outcome: 'success' }], 'r1') },
    ];
    expect(overheadSamples(records, new Map([[1, [{ runner: 'r1', seconds: 40 }]]]))).toEqual([]);
  });
});

describe('median', () => {
  it('handles odd and even lengths', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(() => median([])).toThrow();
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
