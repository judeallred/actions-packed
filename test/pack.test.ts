import { describe, expect, it } from 'vitest';
import { billedIncrements, type EstimatedUnit, type PackOptions, pack } from '../src/pack.js';

const options = (overrides: Partial<PackOptions> = {}): PackOptions => ({
  granularitySeconds: 60,
  overheadSeconds: 0,
  headroomSeconds: 0,
  maxGroupSeconds: 0,
  maxGroups: 0,
  ...overrides,
});

const units = (...seconds: number[]): EstimatedUnit[] =>
  seconds.map((s, i) => ({ name: `u${String(i).padStart(2, '0')}`, seconds: s }));

describe('billedIncrements', () => {
  it('rounds up to whole increments and bills at least one', () => {
    expect(billedIncrements(0, 60)).toBe(1);
    expect(billedIncrements(60, 60)).toBe(1);
    expect(billedIncrements(61, 60)).toBe(2);
    expect(billedIncrements(179.5, 60)).toBe(3);
  });
});

describe('pack', () => {
  it('combines two 70-second units that would each bill two minutes alone', () => {
    const result = pack(units(70, 70), options({ maxGroupSeconds: 180 }));
    expect(result.baselineBilledIncrements).toBe(4);
    expect(result.billedIncrements).toBe(3);
    expect(result.groups).toHaveLength(1);
  });

  it('counts setup time once per group, which is what packing saves', () => {
    const result = pack(units(30, 30, 30), options({ overheadSeconds: 25, maxGroupSeconds: 120 }));
    expect(result.baselineBilledIncrements).toBe(3);
    expect(result.billedIncrements).toBe(2);
    // One job of 25 s setup plus 90 s of work bills two minutes, against three alone.
    expect(result.groups.map((g) => g.estimateSeconds)).toEqual([115]);
  });

  it('by default never makes a group longer than the slowest unit on its own', () => {
    const result = pack(units(197, 80, 70, 60, 50, 40), options({ overheadSeconds: 17 }));
    expect(result.capSeconds).toBe(214);
    for (const group of result.groups) {
      expect(group.estimateSeconds).toBeLessThanOrEqual(214);
    }
  });

  it('runs a unit longer than the cap on its own', () => {
    const result = pack(units(300, 20, 20), options({ maxGroupSeconds: 120 }));
    expect(result.groups.find((g) => g.units.includes('u00'))?.units).toEqual(['u00']);
  });

  it('keeps groups clear of a boundary by the headroom', () => {
    // Together these estimate 55 s, five seconds under a minute. With 10 s of headroom that is too
    // close to call one increment, so two short jobs, which bill the same two increments at worst,
    // are the safer plan. With no headroom, one job billing one increment wins.
    const tight = pack(units(30, 25), options({ maxGroupSeconds: 180, headroomSeconds: 10 }));
    expect(tight.groups).toHaveLength(2);
    const loose = pack(units(30, 25), options({ maxGroupSeconds: 180, headroomSeconds: 0 }));
    expect(loose.groups).toHaveLength(1);
    expect(loose.billedIncrements).toBe(1);
  });

  it('respects max-groups by balancing into that many groups', () => {
    const result = pack(
      units(50, 50, 50, 50, 50, 50),
      options({ maxGroups: 2, maxGroupSeconds: 60 }),
    );
    expect(result.groups).toHaveLength(2);
    expect(result.groups.map((g) => g.workSeconds)).toEqual([150, 150]);
  });

  it('is deterministic regardless of input order', () => {
    const list = units(95, 12, 61, 33, 47, 88, 20, 71, 64, 9);
    const forward = pack(
      list,
      options({ overheadSeconds: 17, headroomSeconds: 10, maxGroupSeconds: 200 }),
    );
    const reversed = pack(
      [...list].reverse(),
      options({ overheadSeconds: 17, headroomSeconds: 10, maxGroupSeconds: 200 }),
    );
    expect(reversed.groups).toEqual(forward.groups);
  });

  it('returns no groups for no units', () => {
    expect(pack([], options()).groups).toEqual([]);
  });

  it('rejects duplicates and invalid numbers', () => {
    expect(() =>
      pack(
        [
          { name: 'a', seconds: 1 },
          { name: 'a', seconds: 2 },
        ],
        options(),
      ),
    ).toThrow(/Duplicate/);
    expect(() => pack([{ name: 'a', seconds: Number.NaN }], options())).toThrow(/invalid estimate/);
    expect(() => pack(units(1), options({ granularitySeconds: 0 }))).toThrow(/granularity/);
    expect(() => pack(units(1), options({ overheadSeconds: -1 }))).toThrow(/overheadSeconds/);
  });

  it('cuts billed minutes substantially on a realistic suite of integration tests', () => {
    // A realistic spread of 37 integration suite times, in seconds: one long suite and many short ones.
    const seconds = [
      180, 85, 72, 66, 64, 62, 60, 58, 57, 55, 54, 52, 50, 49, 48, 47, 46, 45, 44, 43, 42, 40, 38,
      37, 35, 34, 33, 32, 31, 30, 28, 27, 24, 22, 20, 18, 9,
    ];
    const result = pack(units(...seconds), options({ overheadSeconds: 17, headroomSeconds: 10 }));
    expect(result.billedIncrements / result.baselineBilledIncrements).toBeLessThan(0.75);
    expect(result.longestGroupSeconds).toBeLessThanOrEqual(197);
  });
});

describe('pack invariants on random input', () => {
  // A small deterministic generator, so a failure reproduces.
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
  }

  it('places every unit exactly once, respects the cap, and never bills more than one-per-job', () => {
    const next = random(42);
    for (let trial = 0; trial < 300; trial++) {
      const count = 1 + Math.floor(next() * 40);
      const list = units(...Array.from({ length: count }, () => Math.round(next() * 240)));
      const opts = options({
        overheadSeconds: Math.round(next() * 40),
        headroomSeconds: Math.round(next() * 15),
        maxGroupSeconds: next() < 0.5 ? 0 : 60 + Math.round(next() * 300),
      });
      const result = pack(list, opts);
      const placed = result.groups.flatMap((g) => g.units).sort();
      expect(placed).toEqual(list.map((u) => u.name).sort());
      for (const group of result.groups) {
        if (group.units.length > 1) {
          expect(group.estimateSeconds).toBeLessThanOrEqual(result.capSeconds);
        }
      }
      const risk = (seconds: number) => billedIncrements(seconds + opts.headroomSeconds, 60);
      const packedRisk = result.groups.reduce((sum, g) => sum + risk(g.estimateSeconds), 0);
      const soloRisk = list.reduce((sum, u) => sum + risk(u.seconds + opts.overheadSeconds), 0);
      expect(packedRisk).toBeLessThanOrEqual(soloRisk);
    }
  });
});
