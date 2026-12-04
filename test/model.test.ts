import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL_OPTIONS, fitModel, type RunSample } from '../src/model.js';

const options = { ...DEFAULT_MODEL_OPTIONS, defaultSeconds: 90 };
const run = (entries: Record<string, number>): RunSample => new Map(Object.entries(entries));

describe('fitModel', () => {
  it('recovers typical times when runs are identical, with spreads at the prior', () => {
    const runs = [1, 2, 3, 4].map(() => run({ a: 60, b: 30, c: 10 }));
    const model = fitModel(['a', 'b', 'c'], runs, new Map(), options);
    const a = model.units.find((u) => u.name === 'a');
    expect(a?.seconds).toBeCloseTo(60, 6);
    expect(a?.samples).toBe(4);
    // No observed variation shrinks toward zero but never reaches it.
    expect(a?.logSigma).toBeGreaterThan(0);
    expect(a?.logSigma).toBeLessThan(options.priorUnitLogSigma);
  });

  it('attributes a slowdown shared by every unit to the run, not the units', () => {
    const runs = [
      run({ a: 60, b: 30, c: 10, d: 20 }),
      run({ a: 90, b: 45, c: 15, d: 30 }), // the whole run 1.5x slower
      run({ a: 60, b: 30, c: 10, d: 20 }),
      run({ a: 60, b: 30, c: 10, d: 20 }),
    ];
    const model = fitModel(['a', 'b', 'c', 'd'], runs, new Map(), options);
    expect(model.runLogSigma).toBeGreaterThan(options.priorRunLogSigma);
    for (const unit of model.units) {
      // Unit noise stays small because the run factor explains the slow run.
      expect(unit.logSigma).toBeLessThan(options.priorUnitLogSigma);
    }
    expect(model.units.find((u) => u.name === 'a')?.seconds).toBeCloseTo(60, 0);
  });

  it('gives a noisy unit a wider spread than a steady one', () => {
    const runs = [
      run({ steady: 50, noisy: 50, x: 20, y: 20 }),
      run({ steady: 51, noisy: 110, x: 20, y: 20 }),
      run({ steady: 49, noisy: 45, x: 20, y: 20 }),
      run({ steady: 50, noisy: 95, x: 20, y: 20 }),
    ];
    const model = fitModel(['steady', 'noisy', 'x', 'y'], runs, new Map(), options);
    const sigma = (name: string) => model.units.find((u) => u.name === name)?.logSigma ?? 0;
    expect(sigma('noisy')).toBeGreaterThan(2 * sigma('steady'));
  });

  it('plans unknown units from the seed or default with a wide spread', () => {
    const model = fitModel(['seeded', 'unknown'], [], new Map([['seeded', 42]]), options);
    expect(model.units).toEqual([
      {
        name: 'seeded',
        seconds: 42,
        logSigma: options.unknownLogSigma,
        samples: 0,
        source: 'seed',
      },
      {
        name: 'unknown',
        seconds: 90,
        logSigma: options.unknownLogSigma,
        samples: 0,
        source: 'default',
      },
    ]);
    expect(model.runLogSigma).toBeCloseTo(options.priorRunLogSigma, 10);
  });

  it('is not moved far by one outlier sample', () => {
    const runs = [
      run({ a: 46, b: 30, c: 30 }),
      run({ a: 47, b: 30, c: 30 }),
      run({ a: 123, b: 30, c: 30 }),
      run({ a: 45, b: 30, c: 30 }),
      run({ a: 46, b: 30, c: 30 }),
    ];
    const model = fitModel(['a', 'b', 'c'], runs, new Map(), options);
    expect(model.units.find((u) => u.name === 'a')?.seconds).toBeLessThan(50);
  });
});
