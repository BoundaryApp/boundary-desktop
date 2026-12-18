/**
 * The developer's side: `bun conductor.ts <peer id>` starts the counter package against the page
 * that shows that peer id, waits for the run to end, and writes `report.json` and
 * `ctrf-report.json` to the current folder.
 */
import { writeFile } from 'node:fs/promises';
import { toCtrf } from '@boundaryapp/test-runs/ctrf';
import { createRelayTransport } from '@boundaryapp/test-runs/relay';
import { COUNTER_PACKAGE, RELAY_URL, ROOM, TOKEN, startConductor } from './host';

const tester = process.argv[2];
if (!tester) {
  console.error('Usage: bun conductor.ts <peer id shown on the page>');
  process.exit(2);
}

const transport = await createRelayTransport({ url: RELAY_URL, room: ROOM, token: TOKEN, name: 'Developer' });
const { conductor } = startConductor({
  transport,
  me: { identity: transport.me.peer, name: 'Developer' },
  nameOf: (to) => transport.nameOf(to.peer) ?? to.peer,
  writeReport: async (report) => {
    await writeFile('report.json', `${JSON.stringify(report, null, 2)}\n`);
    await writeFile('ctrf-report.json', `${JSON.stringify(toCtrf(report, { name: 'counter-demo' }), null, 2)}\n`);
    return 'report.json';
  },
  transportRunning: () => transport.connected,
});

const done = new Promise<void>((resolve) => {
  conductor.onState(() => {
    if (conductor.state()?.status === 'done') resolve();
  });
});
const started = await conductor.start({ packageId: COUNTER_PACKAGE.pkg.id, channel: ROOM, assignments: { tester } });
if (started.ok === false) {
  console.error(started.error);
  transport.close();
  process.exit(1);
}
console.log('Run started. Answer the cards on the page.');
await done;
for (const step of conductor.state()?.steps ?? []) console.log(`${step.status.padEnd(12)} ${step.id}${step.error ? `: ${step.error}` : ''}`);
console.log('Wrote report.json and ctrf-report.json.');
transport.close();
