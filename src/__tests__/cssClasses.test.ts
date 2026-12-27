import { describe, expect, it } from 'vitest';
import { namedClasses, styledClasses, unusedClasses } from '../../scripts/css-classes.mjs';

const unused = (css: string, source: string) => unusedClasses(styledClasses(css), namedClasses('View.tsx', source));

describe('styledClasses', () => {
  it('gives each class the first line it is styled on', () => {
    const css = '.wb-a,\n.wb-b.is-on {\n  color: red;\n}\n.cs-c :is(.name, .wb-d--e) {}\n.wb-a:hover {}';
    expect([...styledClasses(css)]).toEqual([['wb-a', 1], ['wb-b', 2], ['cs-c', 5], ['wb-d--e', 5]]);
  });

  it('ignores comments, custom properties and other classes', () => {
    const css = '/* .wb-old\n.wb-older */\n.card { color: var(--wb-ink); }\n.wb-a {}';
    expect([...styledClasses(css)]).toEqual([['wb-a', 4]]);
  });
});

describe('unusedClasses', () => {
  it('reports a class nothing names, with its line', () => {
    expect(unused('.wb-live {}\n.wb-dead {}', '<i className="wb-live" />')).toEqual([{ name: 'wb-dead', line: 2 }]);
  });

  it('does not take a longer or shorter class name for a use', () => {
    const source = '<i className="wb-pills wb-row-main" />';
    expect(unused('.wb-pill {}\n.wb-row {}\n.wb-row-main-x {}', source).map((c) => c.name)).toEqual(['wb-pill', 'wb-row', 'wb-row-main-x']);
  });

  it('reads string literals, template literals and markup inside them', () => {
    const source = "const a = on ? 'wb-a' : ''; const b = `wb-b${on ? ' is-on' : ''} wb-c`; el.querySelector('.wb-d > li');";
    expect(unused('.wb-a {} .wb-b {} .wb-c {} .wb-d {}', source)).toEqual([]);
  });

  it('counts a class whose prefix a template literal builds', () => {
    const source = '<i className={`cs-call cs-call-${mode}${full ? " is-full" : ""}`} />';
    expect(unused('.cs-call {}\n.cs-call-floating {}\n.cs-caller {}', source)).toEqual([{ name: 'cs-caller', line: 3 }]);
  });

  it('does not let a template with no hyphen before its value, or a bare wb-, cover other classes', () => {
    const source = "const a = `wb-row${on ? ' is-on' : ''}`; const b = `wb-${kind}`;";
    expect(unused('.wb-row {}\n.wb-row-hint {}', source)).toEqual([{ name: 'wb-row-hint', line: 2 }]);
  });

  it('does not count a class named only in a comment', () => {
    const source = '// wb-old was here\n/* `wb-old` */\nconst view = <i>{/* wb-old */}</i>;';
    expect(unused('.wb-old {}', source)).toEqual([{ name: 'wb-old', line: 1 }]);
  });
});
