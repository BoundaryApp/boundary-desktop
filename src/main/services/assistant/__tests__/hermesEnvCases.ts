/**
 * `.env` texts and what Hermes reads from each, and values with how Hermes writes them. The
 * answers come from `agent/secret_scope.py` `_parse_env_text` and `hermes_cli/config.py`
 * `_quote_env_value` in `nousresearch/hermes-agent:v1.0.0` (python-dotenv 1.2.4).
 * `stackEnv.test.ts` holds Boundary's Hermes dialect to them, and `hermesEnv.stack.test.ts`
 * checks the running Hermes still gives them. All values are made up.
 */
export const HERMES_ENV_CASES: ReadonlyArray<{ text: string; env: Record<string, string> }> = [
  { text: "A=1\nB=two\n", env: {"A":"1","B":"two"} },
  { text: "\uFEFFA=1\n", env: {"A":"1"} },
  { text: "# comment\nA=1\n  # indented comment\nB=2", env: {"A":"1","B":"2"} },
  { text: "export A=1\n  export   B = two\nexportC=3\n", env: {"A":"1","B":"two","exportC":"3"} },
  { text: "A=\"x\\\"y\"\nB=\"back\\\\slash\"\n", env: {"A":"x\"y","B":"back\\slash"} },
  { text: "A='it\\'s'\nB='a\\\\b'\nC='raw\\n'\n", env: {"A":"it's","B":"a\\b","C":"raw\\n"} },
  { text: "A=\"line1\\nline2\\ttab\\x\"\n", env: {"A":"line1\nline2\ttab\\x"} },
  { text: "A=\"multi\nline\"\nB=after\n", env: {"A":"multi\nline","B":"after"} },
  { text: "A='multi\nline'\nB=after\n", env: {"A":"multi\nline","B":"after"} },
  { text: "A=\"q\" # trailing\nB='s' #t\nC=\"q\"junk\nD=ok\n", env: {"A":"q","B":"s","D":"ok"} },
  { text: "A=value # comment\nB=value#nocomment\nC= # empty\nD=#hash\nE=\n", env: {"A":"value","B":"value#nocomment","C":"","D":"#hash","E":""} },
  { text: "A=\"unclosed\nB=1\n", env: {"B":"1"} },
  { text: "JUSTKEY\nA=1\nA\n", env: {"A":"1"} },
  { text: "A=1\nA=2\n", env: {"A":"2"} },
  { text: "=novalue\nA=1\n", env: {"A":"1"} },
  { text: "'quoted key'=v\nweird-key.x=1\n1ABC=2\n", env: {"quoted key":"v","weird-key.x":"1","1ABC":"2"} },
  { text: "A=1\r\nB=\"x\"\r\nC='y'\r\n", env: {"A":"1","B":"x","C":"y"} },
  { text: "A=1\rB=2\r", env: {"A":"1","B":"2"} },
  { text: "A=  spaced value  \nB=a\tb # c\n", env: {"A":"spaced value","B":"a\tb"} },
  { text: "A=${OTHER}\nB=\"${X}\"\n", env: {"A":"${OTHER}","B":"${X}"} },
  { text: "A#B=1\nC=2\n", env: {"C":"2"} },
  { text: "  A=1  \n\n\n  B=2\n", env: {"A":"1","B":"2"} },
  { text: "A=\"x\" \nB='y'\t\n", env: {"A":"x","B":"y"} },
  { text: "A=\"a\\'b\"\nB=\"\\a\\b\\f\\v\\r\"\n", env: {"A":"a'b","B":"\u0007\b\f\u000b\r"} },
  { text: "A=\u00FCn\u00EFcode\nB=\"\u00E9\\\"\"\n", env: {"A":"\u00FCn\u00EFcode","B":"\u00E9\""} },
  { text: "A=x\\\"y\nB=c:\\path\n", env: {"A":"x\\\"y","B":"c:\\path"} },
  { text: "A='a' 'b'\nB=1\n", env: {"B":"1"} },
  { text: "export\nexport =1\nexport A\n", env: {} },
  { text: "A=1\n\uFEFFC=1\n", env: {"A":"1","\uFEFFC":"1"} },
  { text: "A=x\u0085#c\nB=\u00A0y\u00A0\n", env: {"A":"x","B":"y"} },
  { text: "\u001cA=1\nB=\u3000z \u2028\n", env: {"A":"1","B":"z"} },
  { text: "\uFEFF\uFEFFA=1\n", env: {"\uFEFFA":"1"} },
];

/** A value and the text Hermes writes after `KEY=` for it. */
export const HERMES_ENV_QUOTED: ReadonlyArray<{ value: string; written: string }> = [
  { value: "plain", written: "plain" },
  { value: "a b", written: "\"a b\"" },
  { value: "pa ss#word", written: "\"pa ss#word\"" },
  { value: "x #y", written: "\"x #y\"" },
  { value: "\"leading", written: "\"\\\"leading\"" },
  { value: "'single", written: "\"'single\"" },
  { value: "it's", written: "\"it's\"" },
  { value: "back\\slash", written: "back\\slash" },
  { value: "back\\ and space", written: "\"back\\\\ and space\"" },
  { value: "a\"b c", written: "\"a\\\"b c\"" },
  { value: "tab\there", written: "\"tab\there\"" },
  { value: "new\nline", written: "\"new\nline\"" },
  { value: "\\n literal", written: "\"\\\\n literal\"" },
  { value: "trailing ", written: "\"trailing \"" },
  { value: "  lead", written: "\"  lead\"" },
  { value: "#start", written: "\"#start\"" },
  { value: "c:\\path", written: "c:\\path" },
  { value: "${VAR}", written: "${VAR}" },
  { value: "\u00E9 \u00FC", written: "\"\u00E9 \u00FC\"" },
  { value: "a\u001cb", written: "\"a\u001cb\"" },
  { value: "x\\\"y", written: "\"x\\\\\\\"y\"" },
  { value: "", written: "" },
];
