/**
 * Word splitting for `host_run` commands, shared by the transcript labels (`hostRunLabel.ts`) and
 * the write predictor (`hostRunPredict.ts`) so both read a command the same way.
 */

export interface ShellStage {
  words: string[];
  redirects: { op: '>' | '>>' | '<' | '2>' | '2>>' | '&>'; target: string }[];
}

/** Commands (split on `;`, `&&`, `||`), each a list of pipeline stages, each a list of words. */
export function splitWordsLenient(command: string): string[][][] {
  const commands: string[][][] = [];
  let stages: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endStage = (): void => {
    endWord();
    if (words.length) stages.push(words);
    words = [];
  };
  const endCommand = (): void => {
    endStage();
    if (stages.length) commands.push(stages);
    stages = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "'" || ch === '"') {
      const close = command.indexOf(ch, i + 1);
      const end = close === -1 ? command.length : close;
      word += command.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (ch === '\\' && i + 1 < command.length) {
      word += command[i + 1];
      inWord = true;
      i += 1;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '\n' || ch === ';') {
      endCommand();
    } else if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      endCommand();
      i += 1;
    } else if (ch === '|') {
      endStage();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

type RedirectOp = ShellStage['redirects'][number]['op'];

/** `$NAME` or `${NAME}` at `at`: the name and how many characters the reference takes. */
function variableAt(command: string, at: number): { name: string; length: number } | null {
  const match = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/.exec(command.slice(at));
  return match ? { name: match[1] ?? match[2], length: match[0].length } : null;
}

/**
 * Commands (split on `;`, newline, `&&`, `||`), each a list of pipeline stages, with redirections
 * pulled out of the words. Returns null for syntax Boundary won't read ahead: `$` and backquote
 * expansion, process substitution, heredocs, subshell parens, brace expansion, comments,
 * background `&`, an unclosed quote, and a redirection with no target.
 *
 * `vars` names the variables that may be expanded, unquoted or in double quotes, as `$NAME` or
 * `${NAME}`. Their values must hold no spaces or glob characters, since an unquoted expansion
 * would split or match on them. Any other `$` still returns null.
 */
export function splitCommandLine(command: string, vars: Readonly<Record<string, string>> = {}): ShellStage[][] | null {
  const expand = (at: number): { value: string; length: number } | null => {
    const ref = variableAt(command, at);
    if (!ref || !Object.prototype.hasOwnProperty.call(vars, ref.name)) return null;
    return { value: vars[ref.name], length: ref.length };
  };
  const commands: ShellStage[][] = [];
  let stages: ShellStage[] = [];
  let stage: ShellStage = { words: [], redirects: [] };
  let word = '';
  let inWord = false;
  let quoted = false;
  let pending: RedirectOp | null = null;

  const endWord = (): void => {
    if (!inWord) return;
    if (pending) {
      stage.redirects.push({ op: pending, target: word });
      pending = null;
    } else {
      stage.words.push(word);
    }
    word = '';
    inWord = false;
    quoted = false;
  };
  const endStage = (): boolean => {
    endWord();
    if (pending) return false;
    if (stage.words.length || stage.redirects.length) stages.push(stage);
    stage = { words: [], redirects: [] };
    return true;
  };
  const endCommand = (): boolean => {
    if (!endStage()) return false;
    if (stages.length) commands.push(stages);
    stages = [];
    return true;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return null;
      word += command.slice(i + 1, close);
      inWord = true;
      quoted = true;
      i = close;
    } else if (ch === '"') {
      let j = i + 1;
      let text = '';
      for (; j < command.length && command[j] !== '"'; j += 1) {
        if (command[j] === '$') {
          const variable = expand(j);
          if (!variable) return null;
          text += variable.value;
          j += variable.length - 1;
          continue;
        }
        if (command[j] === '`') return null;
        if (command[j] === '\\' && j + 1 < command.length && '"\\$`'.includes(command[j + 1])) j += 1;
        text += command[j];
      }
      if (j >= command.length) return null;
      word += text;
      inWord = true;
      quoted = true;
      i = j;
    } else if (ch === '\\') {
      if (i + 1 >= command.length || command[i + 1] === '\n') return null;
      word += command[i + 1];
      inWord = true;
      quoted = true;
      i += 1;
    } else if (ch === '$') {
      const variable = expand(i);
      if (!variable) return null;
      word += variable.value;
      inWord = true;
      quoted = true;
      i += variable.length - 1;
    } else if (ch === '`' || ch === '(' || ch === ')' || ch === '{') {
      return null;
    } else if (ch === '#' && !inWord) {
      return null;
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else if (ch === '\n' || ch === ';') {
      if (!endCommand()) return null;
    } else if (ch === '&' && command[i + 1] === '&') {
      if (!endCommand()) return null;
      i += 1;
    } else if (ch === '|' && command[i + 1] === '|') {
      if (!endCommand()) return null;
      i += 1;
    } else if (ch === '|') {
      if (command[i + 1] === '&') return null;
      if (!endStage()) return null;
    } else if (ch === '&') {
      if (command[i + 1] !== '>' || command[i + 2] === '>' || pending) return null;
      endWord();
      pending = '&>';
      i += 1;
    } else if (ch === '>' || ch === '<') {
      if (pending) return null;
      let fd = '';
      if (inWord && !quoted && /^[0-9]+$/.test(word)) {
        fd = word;
        word = '';
        inWord = false;
      } else {
        endWord();
        if (pending) return null;
      }
      const next = command[i + 1];
      if (ch === '<') {
        if (next === '<' || next === '(' || next === '&' || next === '>') return null;
        if (fd !== '' && fd !== '0') return null;
        pending = '<';
      } else {
        if (next === '(' || next === '|') return null;
        if (next === '&') {
          // `2>&1`, `>&2`, `>&-`: a descriptor copy, not a file.
          const dup = /^&([0-9]+|-)(?=[\s;&|]|$)/.exec(command.slice(i + 1));
          if (!dup || (fd !== '' && fd !== '1' && fd !== '2')) return null;
          i += dup[0].length;
          continue;
        }
        const append = next === '>';
        if (fd !== '' && fd !== '1' && fd !== '2') return null;
        if (append && (command[i + 2] === '>' || command[i + 2] === '&')) return null;
        const err = fd === '2';
        pending = append ? (err ? '2>>' : '>>') : err ? '2>' : '>';
        if (append) i += 1;
      }
    } else {
      word += ch;
      inWord = true;
    }
  }
  return endCommand() ? commands : null;
}
