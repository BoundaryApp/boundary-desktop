import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const coreDir = join(import.meta.dirname, '..');

function coreFiles(): string[] {
  return readdirSync(coreDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => join(coreDir, e.name));
}

function importsOf(files: string[]): Array<[string, string]> {
  const pattern = /^\s*(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;
  const found: Array<[string, string]> = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(pattern)) found.push([file, m[1] ?? m[2]]);
  }
  return found;
}

describe('core library boundary', () => {
  it('has files to check', () => {
    expect(coreFiles().length).toBeGreaterThan(0);
  });
  it('core imports only core files and zod', () => {
    for (const [file, specifier] of importsOf(coreFiles())) {
      expect(specifier === 'zod' || (specifier.startsWith('./') && !specifier.includes('..')), `${file} imports ${specifier}`).toBe(true);
    }
  });
  it('core never names the host app or its services', () => {
    for (const file of coreFiles()) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/boundary|circles|electron|hermes/i);
    }
  });
});
