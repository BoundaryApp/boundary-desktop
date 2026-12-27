/**
 * An in-memory stand-in for electron-store, for tests that mock it. Like the real one, a dotted
 * key names a nested value, `defaults` fill in keys that were never set, and values are copied
 * through JSON on the way in and out. All stores in one test file share one set of values.
 */
type Values = Record<string, unknown>;

let defaults: Values = {};
let values: Values = {};

const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));
const isObject = (value: unknown): value is Values => typeof value === 'object' && value !== null;

/** What the store holds, for a test to set up and check. */
export const stored = {
  /** Start over with the defaults and `next`. */
  reset(next: Values = {}): void {
    values = copy({ ...defaults, ...next });
  },
  get(key: string): unknown {
    let value: unknown = values;
    for (const part of key.split('.')) value = isObject(value) ? value[part] : undefined;
    return copy(value);
  },
  set(key: string, value: unknown): void {
    if (value === undefined) throw new TypeError('Use `delete()` to clear values');
    const parts = key.split('.');
    const last = parts.pop()!;
    let parent = values;
    for (const part of parts) {
      const child = isObject(parent[part]) ? parent[part] : {};
      parent[part] = child;
      parent = child;
    }
    parent[last] = copy(value);
  },
};

export class MemoryStore {
  constructor(options: { defaults?: Values } = {}) {
    defaults = options.defaults ?? {};
    stored.reset();
  }

  get = stored.get;
  set = stored.set;
}
