import { describe, expect, it } from 'vitest';
import { parseAgentDraft, parseSoulDraft, stripAgentDraftFence, stripDraftFences } from '../agentDraft';

describe('parseAgentDraft', () => {
  it('returns null without a fence', () => {
    expect(parseAgentDraft('Here is a draft for a recruiter agent.')).toBeNull();
  });

  it('parses a fenced agent-draft block', () => {
    const text = [
      'Here is a draft. Confirm before it exists.',
      '',
      '```agent-draft',
      'displayName: Staff Recruiter',
      'handle: staff-recruiter',
      'role: Own outreach and interview prep.',
      '```',
    ].join('\n');
    expect(parseAgentDraft(text)).toEqual({
      displayName: 'Staff Recruiter',
      handle: 'staff-recruiter',
      role: 'Own outreach and interview prep.',
    });
  });

  it('requires displayName and role', () => {
    expect(
      parseAgentDraft('```agent-draft\ndisplayName: Only Name\n```')
    ).toBeNull();
  });
});

describe('stripAgentDraftFence', () => {
  it('leaves the prose around the fence', () => {
    const text = [
      'Here is a draft.',
      '',
      '```agent-draft',
      'displayName: Staff Recruiter',
      'handle: staff-recruiter',
      'role: Own outreach.',
      '```',
      '',
      'Create it when ready.',
    ].join('\n');
    expect(stripAgentDraftFence(text)).toBe('Here is a draft.\n\nCreate it when ready.');
  });
});

describe('souls in draft blocks (ADR 0075 §5, §6)', () => {
  it('reads a soul after a bare soul: line', () => {
    const d = parseAgentDraft('```agent-draft\ndisplayName: Scout\nrole: Finds.\nsoul:\n# Scout\n\nLine two\n```');
    expect(d).toEqual({ displayName: 'Scout', handle: 'Scout', role: 'Finds.', soul: '# Scout\n\nLine two' });
  });

  it('keeps inner fences in a four-backtick block', () => {
    const text = [
      '````agent-draft',
      'displayName: Coder',
      'role: Writes code.',
      'soul:',
      '# Coder',
      '',
      '```js',
      'x()',
      '```',
      '',
      'After the code.',
      '````',
      'Prose after.',
    ].join('\n');
    expect(parseAgentDraft(text)?.soul).toBe('# Coder\n\n```js\nx()\n```\n\nAfter the code.');
    expect(stripDraftFences(text)).toBe('Prose after.');
  });

  it('ends a three-backtick block at the first fence', () => {
    const text = ['```agent-draft', 'displayName: Coder', 'role: Writes code.', 'soul:', '# Coder', '```js', 'x()', '```', 'rest', '```'].join('\n');
    expect(parseAgentDraft(text)?.soul).toBe('# Coder\n```js\nx()');
  });

  it('empty soul after soul: means no soul', () => {
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul:\n\n```')?.soul).toBeUndefined();
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\n```')).toEqual({ displayName: 'A', handle: 'A', role: 'B' });
  });

  it('a key line after soul: belongs to the soul', () => {
    const d = parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul:\n# A\nrole: x\n```');
    expect(d?.role).toBe('B');
    expect(d?.soul).toBe('# A\nrole: x');
  });

  it('keeps indentation and inner blank lines, drops only the blank lines around the soul', () => {
    const d = parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul:\n\n# A\n\n  - indented\n\n\n```');
    expect(d?.soul).toBe('# A\n\n  - indented');
  });

  it('reads CRLF text', () => {
    const d = parseAgentDraft('```agent-draft\r\ndisplayName: A\r\nrole: B\r\nsoul:\r\n# A\r\nMine\r\n```');
    expect(d?.soul).toBe('# A\nMine');
  });

  it('an unclosed block is not a draft yet', () => {
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul:\n# A')).toBeNull();
    expect(parseSoulDraft('```soul-draft\nsoul:\n# A')).toBeNull();
  });

  it('parseSoulDraft with and without agent:', () => {
    expect(parseSoulDraft('Here.\n```soul-draft\nagent: @Scout\nsoul:\n# Scout\n\nNew.\n```')).toEqual({
      agentHandle: 'Scout',
      soul: '# Scout\n\nNew.',
    });
    expect(parseSoulDraft('```soul-draft\nsoul:\n# Me\n```')).toEqual({ agentHandle: null, soul: '# Me' });
  });

  it('soul-draft with empty soul is null', () => {
    expect(parseSoulDraft('```soul-draft\nagent: scout\nsoul:\n\n```')).toBeNull();
    expect(parseSoulDraft('```soul-draft\nagent: scout\n```')).toBeNull();
  });

  it('a soul-draft block is not an agent-draft', () => {
    expect(parseAgentDraft('```soul-draft\ndisplayName: A\nrole: B\nsoul:\nx\n```')).toBeNull();
    expect(parseSoulDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul:\nx\n```')).toBeNull();
  });

  it('stripDraftFences removes both kinds and keeps the prose', () => {
    const text = 'One.\n\n```agent-draft\ndisplayName: A\nrole: B\n```\n\nTwo.\n\n```soul-draft\nsoul:\nx\n```\n\nThree.';
    expect(stripDraftFences(text)).toBe('One.\n\nTwo.\n\nThree.');
    expect(stripAgentDraftFence(text)).toBe('One.\n\nTwo.\n\nThree.');
  });
});

describe('soul: | and one-line souls', () => {
  it('reads a YAML-style `soul: |` block and drops its indentation', () => {
    const text = '```agent-draft\ndisplayName: Scout\nrole: Finds.\nsoul: |\n  # Scout\n\n  Line two\n    indented\n```';
    expect(parseAgentDraft(text)?.soul).toBe('# Scout\n\nLine two\n  indented');
  });

  it('reads `soul: |-` the same way', () => {
    expect(parseSoulDraft('```soul-draft\nsoul: |-\n  Be brief.\n```')?.soul).toBe('Be brief.');
  });

  it('reads a one-line soul', () => {
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\nsoul: Be brief.\n```')?.soul).toBe('Be brief.');
    expect(parseSoulDraft('```soul-draft\nagent: a\nsoul: Be brief.\n```')).toEqual({ agentHandle: 'a', soul: 'Be brief.' });
  });
});

describe('fences inside other fences', () => {
  it('an agent-draft example inside a soul-draft is not a card', () => {
    const text = [
      '````soul-draft',
      'soul:',
      '# Recruiter',
      'When you propose an agent, write:',
      '```agent-draft',
      'displayName: Example',
      'role: Example role.',
      '```',
      '````',
    ].join('\n');
    expect(parseAgentDraft(text)).toBeNull();
    expect(parseSoulDraft(text)?.soul).toContain('```agent-draft');
  });

  it('a draft shown as an example in another code block is not a card', () => {
    const text = 'The format is:\n\n````markdown\n```agent-draft\ndisplayName: A\nrole: B\n```\n````\n\nDone.';
    expect(parseAgentDraft(text)).toBeNull();
    expect(stripDraftFences(text)).toBe(text);
  });

  it('a real draft after an example block is still found', () => {
    const text = '```text\nnot a draft\n```\n\n```agent-draft\ndisplayName: A\nrole: B\n```';
    expect(parseAgentDraft(text)).toEqual({ displayName: 'A', handle: 'A', role: 'B' });
  });
});

describe('fence forms the old parser took', () => {
  it('a longer closing fence ends the block', () => {
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B\n````')).toEqual({ displayName: 'A', handle: 'A', role: 'B' });
  });

  it('a closing fence on the last line ends the block', () => {
    expect(parseAgentDraft('```agent-draft\ndisplayName: A\nrole: B```\n\nAfter.')).toEqual({ displayName: 'A', handle: 'A', role: 'B' });
    expect(stripDraftFences('Before.\n\n```agent-draft\ndisplayName: A\nrole: B```\n\nAfter.')).toBe('Before.\n\nAfter.');
  });

  it('words after the kind on the opening line are allowed', () => {
    expect(parseAgentDraft('```agent-draft yaml\ndisplayName: A\nrole: B\n```')).toEqual({ displayName: 'A', handle: 'A', role: 'B' });
  });

  it('a longer kind name is not the kind', () => {
    expect(parseAgentDraft('```agent-drafts\ndisplayName: A\nrole: B\n```')).toBeNull();
  });
});
