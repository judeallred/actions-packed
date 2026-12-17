import { describe, expect, it } from 'vitest';
import type { RunSample } from '../src/model.js';
import { groupLabel, timingArtifactName, timingArtifactPoolPrefix } from '../src/naming.js';
import { buildPlan, MIN_OVERHEAD_SAMPLES, type PlanOptions, planSummary } from '../src/plan.js';

const options: PlanOptions = {
  granularitySeconds: 60,
  overheadSeconds: 20,
  headroomSeconds: 0,
  maxGroupSeconds: 180,
  maxGroups: 0,
  defaultSeconds: 90,
  runFactor: false,
};

const runs = (count: number, entries: Record<string, number>): RunSample[] =>
  Array.from({ length: count }, () => new Map(Object.entries(entries)));

describe('buildPlan', () => {
  it('produces a matrix the run action can consume', () => {
    const plan = buildPlan(
      ['a', 'b', 'c'],
      runs(3, { a: 60, b: 50, c: 40 }),
      new Map(),
      [],
      options,
    );
    const units = plan.matrix.include.flatMap((entry) => entry.units.split(' ')).sort();
    expect(units).toEqual(['a', 'b', 'c']);
    for (const entry of plan.matrix.include) {
      expect(entry.group).toMatch(/^\d+$/);
      expect(entry.estimate).toBeGreaterThan(0);
    }
  });

  it('pads group numbers so they sort', () => {
    const many = Array.from({ length: 12 }, (_, i) => `u${i}`);
    const plan = buildPlan(many, [], new Map(), [], {
      ...options,
      maxGroupSeconds: 120,
      defaultSeconds: 95,
    });
    expect(plan.matrix.include[0]?.group).toBe('01');
  });

  it('refuses to plan nothing', () => {
    expect(() => buildPlan([], [], new Map(), [], options)).toThrow(/No units/);
  });

  it('learns setup time once there are enough measured jobs', () => {
    const few = buildPlan(['a'], runs(3, { a: 30 }), new Map(), [40, 42], options);
    expect(few.overheadSource).toBe('configured');
    expect(few.overheadSeconds).toBe(20);
    const enough = buildPlan(
      ['a'],
      runs(3, { a: 30 }),
      new Map(),
      Array.from({ length: MIN_OVERHEAD_SAMPLES }, (_, i) => 40 + i),
      options,
    );
    expect(enough.overheadSource).toBe('learned');
    expect(enough.overheadSeconds).toBe(41);
  });

  it('reports units planned without history and units with thin history', () => {
    const plan = buildPlan(['a', 'b'], runs(1, { a: 30 }), new Map(), [], options);
    const text = planSummary(plan, 60);
    expect(text).toMatch(/1 units have no timing history yet.*b \(90 s, default\)/s);
    expect(text).toMatch(/fewer than 3 samples.*: a/s);
    expect(text).toMatch(/Setup per job: 20 s \(configured\)/);
    expect(text).not.toMatch(/exclude/);
  });

  it('lists the units exclude left out and the patterns that matched nothing', () => {
    const plan = buildPlan(['a'], [], new Map(), [], options);
    const text = planSummary(plan, 60, {
      excluded: ['shard:a', 'shard:b'],
      unmatchedExcludes: ['old-unit'],
    });
    expect(text).toContain(
      '2 units were left out by `exclude` and will not run in this pool: shard:a, shard:b.',
    );
    expect(text).toContain('These `exclude` patterns match no unit: `old-unit`.');
  });
});

describe('naming', () => {
  it('builds artifact names the history reader can find', () => {
    const name = timingArtifactName('integration suites', '07', '2');
    expect(name).toBe('actions-packed-timings-integration-suites-07-2');
    expect(name.startsWith(timingArtifactPoolPrefix('integration suites'))).toBe(true);
  });

  it('shortens long labels and says how many it left out', () => {
    expect(groupLabel(['a', 'b'])).toBe('a + b');
    const label = groupLabel(
      Array.from({ length: 30 }, (_, i) => `unit-number-${i}`),
      60,
    );
    expect(label.length).toBeLessThanOrEqual(60);
    expect(label).toMatch(/ \+ \d+ more$/);
  });
});
