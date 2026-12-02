import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = fileURLToPath(new URL('../worker-supervisor/AgentCommons.WorkerSupervisor.exe', import.meta.url));
const manifest = fileURLToPath(new URL('../../release.json', import.meta.url));
const supervised = new WeakSet<ChildProcess>();

export function spawnLocalWorker(file: string, args: string[], options: SpawnOptions & { cwd: string }): ChildProcess {
  if (process.platform !== 'win32') return spawn(file, args, options);
  const supervisor = fs.existsSync(manifest) ? binary : process.env.AC_WINDOWS_SUPERVISOR ?? binary;
  if (!path.isAbsolute(supervisor) || !fs.existsSync(supervisor))
    throw new Error('Windows worker supervisor is missing; build or reinstall it before running local workers');
  if (!path.isAbsolute(file)) throw new Error('Windows worker executable must resolve to an absolute path');
  const pipe = randomUUID().replaceAll('-', '');
  const child = spawn(supervisor, [pipe, String(process.pid), options.cwd, file, ...args], options);
  supervised.add(child);
  let socket: net.Socket | undefined, retry: NodeJS.Timeout | undefined, exited = false;
  const connect = () => {
    if (exited) return;
    const candidate = net.createConnection(`\\\\.\\pipe\\ac-worker-${pipe}`);
    socket = candidate;
    candidate.on('data', () => { /* The supervisor confirmed containment before resuming the worker. */ });
    candidate.once('error', () => {
      candidate.destroy();
      if (!exited) retry = setTimeout(connect, 25).unref();
    });
  };
  const close = () => { exited = true; clearTimeout(retry); socket?.destroy(); };
  child.once('error', close);
  child.once('exit', close);
  connect();
  return child;
}

export function stopSupervisedWorker(child: ChildProcess): boolean {
  if (!supervised.has(child)) return false;
  // Node terminates through its child handle. The supervisor's Job Object closes with it.
  child.kill();
  return true;
}
