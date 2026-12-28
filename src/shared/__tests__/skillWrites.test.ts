import { describe, expect, it } from 'vitest';
import {
  isSkillApprovalOff,
  parsePendingSkillWrites,
  parseSkillApproval,
  pendingSkillDiff,
  readsWeb,
  skillDescription,
  skillWriteName,
  skillWriteOps,
  skillWriteOutcome,
  stagedPendingId,
  summarySkillName,
  type StagedSkillWrite,
} from '../skillWrites';

describe('stagedPendingId', () => {
  const staged = {
    success: true,
    staged: true,
    pending_id: 'ab12cd34',
    gist: 'create x',
    message: '…',
  };

  it('reads an object or a JSON string', () => {
    expect(stagedPendingId(staged)).toBe('ab12cd34');
    expect(stagedPendingId(JSON.stringify(staged))).toBe('ab12cd34');
  });

  it('is null for a write that was not staged', () => {
    expect(stagedPendingId({ ...staged, staged: false })).toBeNull();
    expect(stagedPendingId({ success: true, staged: true })).toBeNull();
    expect(stagedPendingId({ success: true, staged: true, pending_id: '' })).toBeNull();
    expect(stagedPendingId({ success: true, message: 'Skill created' })).toBeNull();
    expect(stagedPendingId('not json')).toBeNull();
    expect(stagedPendingId(undefined)).toBeNull();
  });
});

describe('skillWriteOps', () => {
  it('reads a batch of operations', () => {
    const ops = skillWriteOps({
      operations: [
        {
          action: 'create',
          name: 'tidy',
          content: '---\nname: tidy\n---\nbody',
          category: 'home',
        },
        {
          action: 'write_file',
          name: 'tidy',
          file_path: 'references/a.md',
          file_content: 'A',
        },
        {
          action: 'patch',
          name: 'tidy',
          old_string: 'body',
          new_string: 'Body',
          replace_all: true,
        },
        { action: 'launch', name: 'tidy' },
      ],
    });
    expect(ops).toEqual([
      {
        action: 'create',
        name: 'tidy',
        content: '---\nname: tidy\n---\nbody',
        category: 'home',
      },
      {
        action: 'write_file',
        name: 'tidy',
        filePath: 'references/a.md',
        fileContent: 'A',
      },
      {
        action: 'patch',
        name: 'tidy',
        oldString: 'body',
        newString: 'Body',
        replaceAll: true,
      },
    ]);
  });

  it('reads the flat shape', () => {
    expect(skillWriteOps({ action: 'delete', name: 'old' })).toEqual([{ action: 'delete', name: 'old' }]);
  });

  it('is empty without operations', () => {
    expect(skillWriteOps(undefined)).toEqual([]);
    expect(skillWriteOps({})).toEqual([]);
    expect(skillWriteOps({ operations: 'x' })).toEqual([]);
  });
});

describe('skillDescription', () => {
  it('reads the frontmatter description', () => {
    expect(skillDescription('---\nname: tidy\ndescription: Tidy the desk\n---\nbody')).toBe('Tidy the desk');
    expect(skillDescription('---\ndescription: "Quoted one"\n---\n')).toBe('Quoted one');
  });

  it('is null without one', () => {
    expect(skillDescription('# Tidy\nbody')).toBeNull();
    expect(skillDescription('---\nname: tidy\n---\ndescription: not frontmatter')).toBeNull();
  });
});

describe('readsWeb', () => {
  it('names the web and browser tools', () => {
    expect(readsWeb('web_extract')).toBe(true);
    expect(readsWeb('web_search')).toBe(true);
    expect(readsWeb('browser_exec')).toBe(true);
    expect(readsWeb('terminal')).toBe(false);
  });

  // The stack turns Hermes's own web tools off, so these are the names a turn reports.
  it('names the stack’s SearXNG tools', () => {
    expect(readsWeb('mcp__searxng__searxng_web_search')).toBe(true);
    expect(readsWeb('mcp__searxng__web_url_read')).toBe(true);
    expect(readsWeb('mcp__boundary__write_file')).toBe(false);
  });
});

describe('skillWriteOutcome', () => {
  it('reads each Hermes reply', () => {
    expect(skillWriteOutcome('approve', 'Approved 1 skills write(s).')).toBe('saved');
    expect(skillWriteOutcome('approve', 'Approved 0 skills write(s).\nFailed:\n  ab12cd34: name exists')).toEqual({
      failed: 'name exists',
    });
    // Hermes v0.23.2's reply when the name is taken.
    expect(
      skillWriteOutcome(
        'approve',
        "Approved 0 skills write(s).\nFailed:\n  fe6f924f: operations[0] (create on 'dup') failed: A skill named 'dup' already exists at /opt/data/skills/dup. — batch aborted, all touched skills rolled back."
      )
    ).toEqual({
      failed:
        "operations[0] (create on 'dup') failed: A skill named 'dup' already exists at /opt/data/skills/dup. — batch aborted, all touched skills rolled back.",
    });
    expect(skillWriteOutcome('reject', "Rejected pending skills write 'ab12cd34'.")).toBe('discarded');
    expect(skillWriteOutcome('approve', "No pending skills write with id 'ab12cd34'.")).toBe('gone');
    expect(skillWriteOutcome('reject', "No pending skills write with id 'ab12cd34'.")).toBe('gone');
    expect(skillWriteOutcome('approve', 'Something else')).toEqual({
      failed: 'Something else',
    });
  });
});

// Reply text as hermes_cli/write_approval_commands.py builds it in Hermes v0.23.2.
describe('parsePendingSkillWrites', () => {
  it('reads each record, oldest first, and the background review tag', () => {
    const reply = [
      'Pending skills writes (2):',
      "  ab12cd34  create 'tidy' — Tidy the desk (120 chars)",
      '  ee11ff22 [auto]  batch(2 ops: create, write_file) on notes',
      '',
      'Apply: /skills approve <id>   Reject: /skills reject <id>',
      'Review full diff: /skills diff <id>',
    ].join('\n');
    expect(parsePendingSkillWrites(reply)).toEqual([
      { pendingId: 'ab12cd34', summary: "create 'tidy' — Tidy the desk (120 chars)", background: false },
      { pendingId: 'ee11ff22', summary: 'batch(2 ops: create, write_file) on notes', background: true },
    ]);
  });

  it('reads an empty store, and nothing from any other reply', () => {
    expect(parsePendingSkillWrites('No pending skills writes.')).toEqual([]);
    expect(
      parsePendingSkillWrites('Skill write approval is off (skills.write_approval). Enable it with /skills approval on')
    ).toBeNull();
    expect(parsePendingSkillWrites('')).toBeNull();
  });
});

describe('the gate’s own replies', () => {
  it('reads on and off from a bare /skills approval reply, and nothing else', () => {
    expect(parseSkillApproval('skills.write_approval = on\nSet with: /skills approval <on|off>')).toBe(true);
    expect(parseSkillApproval('skills.write_approval = off\nSet with: /skills approval <on|off>')).toBe(false);
    expect(parseSkillApproval('No pending skills writes.')).toBeNull();
  });

  it('knows the reply /skills pending gives with the gate off', () => {
    expect(isSkillApprovalOff('Skill write approval is off (skills.write_approval). Enable it with /skills approval on')).toBe(true);
    expect(isSkillApprovalOff('No pending skills writes.')).toBe(false);
  });
});

describe('pendingSkillDiff', () => {
  it('drops the heading line', () => {
    expect(pendingSkillDiff("# Pending skill write ab12cd34: create 'tidy'\n\n---\nname: tidy\n---\nBody\n")).toBe(
      '---\nname: tidy\n---\nBody'
    );
  });

  it('reads a gone write as null', () => {
    expect(pendingSkillDiff("No pending skill write with id 'ab12cd34'.")).toBeNull();
    expect(pendingSkillDiff('Usage: /skills diff <id>')).toBeNull();
  });
});

describe('the name a write shows', () => {
  it('reads it from a gist', () => {
    expect(summarySkillName("create 'tidy' — Tidy (12 chars)")).toBe('tidy');
    expect(summarySkillName("write references/a.md in 'tidy'")).toBe('tidy');
    expect(summarySkillName('batch(2 ops: create, patch) on notes, tidy')).toBe('notes');
    expect(summarySkillName('something')).toBeNull();
  });

  it('prefers the operations, then the recovered gist', () => {
    const base: StagedSkillWrite = {
      pendingId: 'a',
      sessionId: 's',
      requestId: '',
      ops: [],
      readWeb: false,
      unreadableOps: 0,
      stagedAt: 0,
    };
    expect(skillWriteName({ ...base, ops: [{ action: 'patch', name: 'p' }, { action: 'create', name: 'c' }] })).toBe('c');
    expect(skillWriteName({ ...base, recovered: { summary: "delete skill 'old'", diff: 'x', background: false } })).toBe(
      'old'
    );
    expect(skillWriteName(base)).toBeNull();
  });
});
