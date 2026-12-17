import { afterEach, describe, expect, it } from 'vitest';
import { lineListInput } from '../src/inputs.js';
import { parseList } from '../src/units.js';

describe('lineListInput', () => {
  afterEach(() => {
    delete process.env['INPUT_GROUP-JOBS'];
  });

  it('reads one pattern per line, so job names keep their spaces and commas', () => {
    // How the runner passes `group-jobs` written as a YAML block.
    process.env['INPUT_GROUP-JOBS'] = 'test *\n  build (01, a + b)  \r\n\n';
    expect(lineListInput('group-jobs')).toEqual(['test *', 'build (01, a + b)']);
    // The list parser used for unit names would break the same input apart.
    expect(parseList(process.env['INPUT_GROUP-JOBS'])).toContain('*');
  });

  it('is empty when the input is not set', () => {
    expect(lineListInput('group-jobs')).toEqual([]);
  });
});
