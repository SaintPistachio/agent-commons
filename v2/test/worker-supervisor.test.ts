import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawnLocalWorker, stopSupervisedWorker } from '../src/worker-supervisor.ts';

const windowsOnly = { skip: process.platform !== 'win32' };
const worker = `const {spawn}=require('node:child_process');
const descendant = spawn(process.execPath, ['-e','setInterval(()=>{},1000)'], {stdio:'ignore'});
console.log(JSON.stringify([process.pid, descendant.pid]));
setInterval(()=>{},1000);`;
const pipeOutput = async (child: ChildProcess): Promise<number[]> => {
  let seen = '';
  for await (const chunk of child.stdout!) {
    seen += String(chunk);
    if (seen.includes('\n')) return JSON.parse(seen.split('\n')[0]);
  }
  throw new Error('Worker did not report the disposable process IDs');
};
async function assertGone(pids: number[]) {
  const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = Date.now() + 5000;
  while (pids.some(running) && Date.now() < deadline) await sleep(30);
  assert.deepEqual(pids.filter(running), []);
}

test('terminating only the disposable service also ends worker and grandchild', windowsOnly, async t => {
  const moduleUrl = new URL('../src/worker-supervisor.ts', import.meta.url).href;
  const source = `import {spawnLocalWorker} from ${JSON.stringify(moduleUrl)};
    spawnLocalWorker(process.execPath, ['-e', ${JSON.stringify(worker)}], {
      cwd:process.cwd(), stdio:['ignore','inherit','inherit'], windowsHide:true
    });`;
  const service = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => service.kill());
  const pids = await pipeOutput(service);
  const exited = once(service, 'exit');
  assert(service.kill());
  await exited;
  await assertGone(pids);
});

test('cancellation closes the supervisor job and ends all contained processes', windowsOnly, async t => {
  const child = spawnLocalWorker(process.execPath, ['-e', worker], { cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => stopSupervisedWorker(child));
  const pids = await pipeOutput(child);
  const closed = once(child, 'close');
  assert(stopSupervisedWorker(child));
  await closed;
  await assertGone(pids);
});
