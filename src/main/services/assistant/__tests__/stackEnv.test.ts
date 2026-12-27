import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseEnv,
  parseHermesEnv,
  quoteHermesEnvValue,
  readEnvFile,
  removeEnvLines,
  removeHermesEnvLines,
  upsertHermesEnvLines,
  STACK_INLINE_COMMENT_KEYS,
  stripInlineEnvComments,
  upsertEnvLines,
} from '../stackEnv';
import { HERMES_ENV_CASES, HERMES_ENV_QUOTED } from './hermesEnvCases';

describe('parseEnv', () => {
  it('reads KEY=value, strips quotes, and skips comments', () => {
    const parsed = parseEnv(`
# comment
ASSISTANT_DATA_ROOT="/Users/you/AssistantData"
OTHER='quoted'
EMPTY=
`);
    expect(parsed).toEqual({
      ASSISTANT_DATA_ROOT: '/Users/you/AssistantData',
      OTHER: 'quoted',
      EMPTY: '',
    });
  });

  it('reads export lines', () => {
    expect(parseEnv('export A=1\n  export   B = two\n')).toEqual({ A: '1', B: 'two' });
  });

  it('strips an unquoted value’s inline comment, as in the stack’s .env.example', () => {
    const parsed = parseEnv(
      [
        'LLM_BINDING_API_KEY=local-llm          # any non-empty string for most local servers',
        'NEO4J_USERNAME=neo4j\t# Neo4j requires the admin user to be neo4j',
        'BLANK= # nothing set',
        'QUOTED="a # b" # trailing',
        'HASH=abc#def',
      ].join('\n')
    );
    expect(parsed).toEqual({
      LLM_BINDING_API_KEY: 'local-llm',
      NEO4J_USERNAME: 'neo4j',
      BLANK: '',
      QUOTED: 'a # b',
      HASH: 'abc#def',
    });
  });

  it('keeps the last value of a repeated key and reads CRLF files', () => {
    expect(parseEnv('A=1\r\nA=2\r\n')).toEqual({ A: '2' });
  });
});

describe('upsertEnvLines', () => {
  it('replaces existing keys in place and appends new ones', () => {
    const before = '# comment\nAPI_SERVER_KEY=abc\nBOUNDARY_BRIDGE_TOKEN=old\n';
    expect(upsertEnvLines(before, { BOUNDARY_BRIDGE_TOKEN: 'new', BOUNDARY_BROWSER_TOKEN: 'b' })).toBe(
      '# comment\nAPI_SERVER_KEY=abc\nBOUNDARY_BRIDGE_TOKEN=new\nBOUNDARY_BROWSER_TOKEN=b\n'
    );
  });

  it('handles an empty file and a file without a trailing newline', () => {
    expect(upsertEnvLines('', { A: '1' })).toBe('A=1\n');
    expect(upsertEnvLines('X=2', { A: '1' })).toBe('X=2\nA=1\n');
    expect(upsertEnvLines('A=0', { A: '1' })).toBe('A=1');
  });

  it('appends after the last non-blank line', () => {
    expect(upsertEnvLines('A=1\n\n', { B: '2' })).toBe('A=1\nB=2\n');
    expect(upsertEnvLines('\n', { B: '2' })).toBe('B=2\n');
  });

  it('rewrites an export line and leaves commented-out keys alone', () => {
    expect(upsertEnvLines('# A=old\nexport A=0\n', { A: '1' })).toBe('# A=old\nA=1\n');
  });

  it('writes a value containing $ as given', () => {
    expect(upsertEnvLines('A=0\n', { A: 'p$&w$1' })).toBe('A=p$&w$1\n');
  });

  it('rewrites every line of a repeated key, so the last one read is the new value', () => {
    expect(upsertEnvLines('A=0\nB=1\nA=2\n', { A: '3' })).toBe('A=3\nB=1\nA=3\n');
  });

  it('returns the contents unchanged when given no values', () => {
    expect(upsertEnvLines('X=2', {})).toBe('X=2');
  });
});

describe('removeEnvLines', () => {
  it('drops only the named keys, export form included', () => {
    const env = 'A=1\nexport BOUNDARY_CALENDAR_X_PASSWORD=secret\n# note\nB=2\n';
    expect(removeEnvLines(env, ['BOUNDARY_CALENDAR_X_PASSWORD'])).toBe('A=1\n# note\nB=2\n');
  });

  it('keeps commented-out lines and the file’s last line ending', () => {
    expect(
      removeEnvLines('A=1\nOPENAI_API_KEY=x\n# OPENAI_API_KEY=y\nB=2', ['OPENAI_API_KEY'])
    ).toBe('A=1\n# OPENAI_API_KEY=y\nB=2');
  });

  it('leaves an empty file empty', () => {
    expect(removeEnvLines('', ['A'])).toBe('');
    expect(removeEnvLines('A=1\n', ['A'])).toBe('');
  });
});

describe('env files', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('reads a file, and gives {} when it is missing', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-env-'));
    const envPath = path.join(dir, '.env');
    expect(readEnvFile(envPath)).toEqual({});
    fs.writeFileSync(envPath, 'A=2\nB=x\n');
    expect(readEnvFile(envPath)).toEqual({ A: '2', B: 'x' });
  });
});

describe('stripInlineEnvComments', () => {
  const keys = STACK_INLINE_COMMENT_KEYS;

  it('drops the trailing comment the pre-v0.3.17 example left on its five keys', () => {
    const before = [
      'LLM_BINDING_API_KEY=local-llm          # any non-empty string for most local servers',
      'NEO4J_URI=bolt://neo4j:7687 # inside the compose network',
      'NEO4J_USERNAME=neo4j\t# Neo4j requires the admin user to be neo4j',
      'NEO4J_PASSWORD=s3cret # change me',
      'GPTR_MCP_URL=http://gptr-mcp:8000/mcp # GPT Researcher',
      '',
    ].join('\n');
    expect(stripInlineEnvComments(before, keys)).toBe(
      [
        'LLM_BINDING_API_KEY=local-llm',
        'NEO4J_URI=bolt://neo4j:7687',
        'NEO4J_USERNAME=neo4j',
        'NEO4J_PASSWORD=s3cret',
        'GPTR_MCP_URL=http://gptr-mcp:8000/mcp',
        '',
      ].join('\n')
    );
  });

  it('leaves quoted values, a # inside a value, other keys and line endings alone', () => {
    const before =
      'NEO4J_PASSWORD="pa ss # word"\r\n' +
      "NEO4J_URI='bolt://x # y'\n" +
      'NEO4J_USERNAME=neo#4j\n' +
      'OTHER_KEY=value # comment\n' +
      '# NEO4J_USERNAME=neo4j # commented out\n' +
      'LLM_BINDING_API_KEY=key';
    expect(stripInlineEnvComments(before, keys)).toBe(before);
  });

  it('keeps a line whose value would be empty without the comment', () => {
    const before = 'NEO4J_PASSWORD= # set me\n';
    expect(stripInlineEnvComments(before, keys)).toBe(before);
  });

  it('keeps the line ending of a rewritten line', () => {
    expect(stripInlineEnvComments('NEO4J_USERNAME=neo4j # x\r\nA=1\n', keys)).toBe('NEO4J_USERNAME=neo4j\r\nA=1\n');
  });
});

describe('parseHermesEnv', () => {
  it.each(HERMES_ENV_CASES.map((c) => [JSON.stringify(c.text), c] as const))('reads %s as Hermes v1.0.0 does', (_, c) => {
    expect(parseHermesEnv(c.text)).toEqual(c.env);
  });

  it('reads escaped quotes and backslashes, comment lines, a BOM and trailing comments', () => {
    const env = parseHermesEnv(
      [
        '\uFEFF# comment',
        'ESCAPED="say \\"hi\\" \\\\ done"',
        'QUOTED_NOTE="q" # note',
        "SINGLE='x # y' # note",
        'TRAILING=value # note',
        'HASH=foo#bar',
      ].join('\n')
    );
    expect(env).toEqual({
      ESCAPED: 'say "hi" \\ done',
      QUOTED_NOTE: 'q',
      SINGLE: 'x # y',
      TRAILING: 'value',
      HASH: 'foo#bar',
    });
  });

  it('reads what parseEnv misreads', () => {
    const text = 'A="x\\"y"\nB="a\\\\b"\nC="q"junk\nexport D=1 # note\n';
    expect(parseHermesEnv(text)).toEqual({ A: 'x"y', B: 'a\\b', D: '1' });
    expect(parseEnv(text)).not.toEqual(parseHermesEnv(text));
  });
});

describe('quoteHermesEnvValue', () => {
  it.each(HERMES_ENV_QUOTED.map((c) => [JSON.stringify(c.value), c] as const))('writes %s as Hermes does', (_, c) => {
    expect(quoteHermesEnvValue(c.value)).toBe(c.written);
    expect(parseHermesEnv(`K=${c.written}\n`).K).toBe(c.value);
  });
});

describe('upsertHermesEnvLines', () => {
  it('quotes values so Hermes reads them back unchanged', () => {
    const values = { A: 'pa ss #word', B: 'say "hi" \\ done', C: "it's", D: 'plain' };
    const next = upsertHermesEnvLines('A=old\n', values);
    expect(next).toBe('A="pa ss #word"\nB="say \\"hi\\" \\\\ done"\nC="it\'s"\nD=plain\n');
    expect(parseHermesEnv(next)).toEqual(values);
  });

  it('rewrites a value over several lines whole and keeps the rest byte-for-byte', () => {
    const before = '# keep\r\nA=1\r\n\n  export B="line1\nline2" # note\nC=3';
    expect(upsertHermesEnvLines(before, { B: 'new' })).toBe('# keep\r\nA=1\r\n\nB=new\nC=3');
    expect(upsertHermesEnvLines(before, { C: '4', D: '5' })).toBe('# keep\r\nA=1\r\n\n  export B="line1\nline2" # note\nC=4\nD=5\n');
  });

  it('leaves the text alone when a value is already there as Hermes wrote it', () => {
    const before = 'A="a b"\nB=x\n';
    expect(upsertHermesEnvLines(before, { A: 'a b', B: 'x' })).toBe(before);
  });
});

describe('removeHermesEnvLines', () => {
  it('drops every assignment of the key, a value over several lines included', () => {
    const before = 'A=1\nB="x\ny"\nC=3\nexport B=again\n';
    expect(removeHermesEnvLines(before, ['B'])).toBe('A=1\nC=3\n');
    expect(removeHermesEnvLines(before, ['missing'])).toBe(before);
  });
});
