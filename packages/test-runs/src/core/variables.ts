const NAME = '[a-zA-Z][a-zA-Z0-9_]*';
const VAR = new RegExp(`\\$\\{(${NAME})\\}`, 'g');
const NAME_ONLY = new RegExp(`^${NAME}$`);

/** True when `name` can be written as `${name}`. */
export function isVariableName(name: string): boolean {
  return NAME_ONLY.test(name);
}

/** True when a string inside `value` has a `${` that isn't part of a valid `${name}` reference. */
export function hasStrayReference(value: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string') return v.replace(VAR, '').includes('${');
    if (Array.isArray(v)) return v.some(walk);
    if (v !== null && typeof v === 'object') return Object.values(v).some(walk);
    return false;
  };
  return walk(value);
}

export type SubstituteResult = { ok: true; value: unknown } | { ok: false; missing: string[] };
export type ExtractResult = { ok: true; vars: Record<string, string> } | { ok: false; missing: string[] };

/** Every `${name}` in any string inside `value`, unique, in first-seen order. */
export function referencedVars(value: unknown): string[] {
  const seen = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(VAR)) seen.add(m[1]);
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v !== null && typeof v === 'object') {
      Object.values(v).forEach(walk);
    }
  };
  walk(value);
  return [...seen];
}

/** Deep copy of `value` with each `${name}` replaced from `vars`. */
export function substitute(value: unknown, vars: Readonly<Record<string, string>>): SubstituteResult {
  const missing = new Set<string>();
  const has = (name: string): boolean => Object.hasOwn(vars, name);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v.replace(VAR, (whole, name: string) => {
        if (has(name)) return vars[name];
        missing.add(name);
        return whole;
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  const out = walk(value);
  return missing.size > 0 ? { ok: false, missing: [...missing] } : { ok: true, value: out };
}

/** Each `save` value is a dotted path into `data`; a found string or number becomes a variable. */
export function extractSaved(save: Record<string, string>, data: Record<string, unknown>): ExtractResult {
  const vars: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, path] of Object.entries(save)) {
    let cur: unknown = data;
    for (const key of path.split('.')) {
      cur =
        cur !== null && typeof cur === 'object' && Object.hasOwn(cur, key)
          ? (cur as Record<string, unknown>)[key]
          : undefined;
    }
    if (typeof cur === 'string' || typeof cur === 'number') vars[name] = String(cur);
    else missing.push(name);
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, vars };
}
