import { describe, expect, it } from 'vitest';
import { groupLabel, timingArtifactName, timingArtifactPoolPrefix } from '../src/naming.js';
import { buildPlan, planSummary } from '../src/plan.js';

const options = {
  granularitySeconds: 60,
  overheadSeconds: 20,
  headroomSeconds: 10,
  maxGroupSeconds: 180,
  maxGroups: 0,
  percentile: 75,
  defaultSeconds: 90,
};

describe('buildPlan', () => {
  it('produces a matrix the run action can consume', () => {
    const plan = buildPlan(
      ['a', 'b', 'c'],
      new Map([
        ['a', [60]],
        ['b', [50]],
        ['c', [40]],
      ]),
      new Map(),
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
    const plan = buildPlan(many, new Map(), new Map(), {
      ...options,
      maxGroupSeconds: 120,
      defaultSeconds: 95,
    });
    expect(plan.matrix.include[0]?.group).toBe('01');
  });

  it('refuses to plan nothing', () => {
    expect(() => buildPlan([], new Map(), new Map(), options)).toThrow(/No units/);
  });

  it('reports units planned without history', () => {
    const plan = buildPlan(['a', 'b'], new Map([['a', [30]]]), new Map(), options);
    expect(planSummary(plan, 60)).toMatch(
      /1 units have no timing history yet.*b \(90 s, default\)/s,
    );
  });
});

describe('naming', () => {
  it('builds artifact names the history reader can find', () => {
    const name = timingArtifactName('integration suites', '07', '2');
    expect(name).toBe('carpool-timings-integration-suites-07-2');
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
