import { extractSaved, hasStrayReference, isVariableName, referencedVars, substitute } from '../variables';

describe('variables', () => {
  it('knows a usable variable name', () => {
    expect(['a', 'msg_1', 'A9'].every(isVariableName)).toBe(true);
    expect(['', '1a', 'my-var', 'a b', '_a'].some(isVariableName)).toBe(false);
  });
  it('spots a "${" that isn’t a reference', () => {
    expect(hasStrayReference({ a: ['x ${ok} y', 'plain $ {'] })).toBe(false);
    expect(hasStrayReference({ a: ['${my-var}'] })).toBe(true);
    expect(hasStrayReference('${ok} then ${')).toBe(true);
  });
  it('finds references deep and once each', () => {
    expect(referencedVars({ a: '${x} and ${y}', b: ['${x}'], c: 3 })).toEqual(['x', 'y']);
  });
  it('substitutes inside strings, arrays and objects', () => {
    expect(substitute({ name: 'test-${run}', ids: ['${msg}'] }, { run: 'r1', msg: 'm1' })).toEqual({
      ok: true,
      value: { name: 'test-r1', ids: ['m1'] },
    });
  });
  it('reports every missing name', () => {
    expect(substitute({ a: '${p}', b: '${q}' }, {})).toEqual({ ok: false, missing: ['p', 'q'] });
  });
  it('leaves text without ${} alone, including a lone $', () => {
    expect(substitute('cost $5', {})).toEqual({ ok: true, value: 'cost $5' });
  });
  it('copies non-string values as they are', () => {
    expect(substitute({ n: 1, b: true, z: null }, {})).toEqual({ ok: true, value: { n: 1, b: true, z: null } });
  });
  it('extracts dotted paths and stringifies numbers', () => {
    expect(extractSaved({ code: 'invite.code', n: 'count' }, { invite: { code: 'abc' }, count: 2 })).toEqual({
      ok: true,
      vars: { code: 'abc', n: '2' },
    });
  });
  it('reports a path that is absent or not a string or number', () => {
    expect(extractSaved({ a: 'x.y', b: 'obj' }, { obj: {} })).toEqual({ ok: false, missing: ['a', 'b'] });
  });
});
