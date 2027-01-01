#!/usr/bin/env bun
/**
 * Tests an add-on version against a stack release and prints its draft entry for a channel file.
 *
 *   bun run addon:certify <add-on> <version> --stack <stack release>
 *
 * For n8n it pulls both versions' images and starts them on made-up data, in a Compose project
 * named `boundary-certify-<random>` with no published ports, and removes the project at the end.
 * The images stay. Other add-ons have no data check yet, so they get `migrates: true`.
 */
import { spawn } from 'node:child_process';
import { main } from '../confidential/terminal';
import { certify, certifyOptions } from './certify';
import { resolveIndex } from './channelPublishing';
import { stackImage } from './stackImage';

/** A command's output. Its environment has nothing that names another Compose project or file. */
function run(command: string, args: string[], timeoutMs: number): Promise<string> {
  const { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { PATH, HOME, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CONFIG },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    let [out, err] = ['', ''];
    child.stdout.on('data', (data: Buffer) => (out += data.toString()));
    child.stderr.on('data', (data: Buffer) => (err += data.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${command} ${args.join(' ')} ${code === null ? 'was stopped or took too long' : `exited ${code}`}\n${err.slice(-2000)}`));
    });
  });
}

let interrupted = false;
// Docker gets the same Ctrl-C and stops, and this process stays to remove what it made.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => (interrupted = true));

await main(async () => {
  await certify(certifyOptions(process.argv.slice(2)), {
    docker: (args, timeoutMs) => run('docker', args, timeoutMs),
    query: async (file, sql) => JSON.parse((await run('sqlite3', ['-json', file, sql], 60_000)) || '[]') as Record<string, unknown>[],
    stackImage,
    resolveIndex,
    print: (line) => console.log(line),
    interrupted: () => interrupted,
  });
});
