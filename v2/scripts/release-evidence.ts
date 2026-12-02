import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultOpenAIHelperRoot } from '../src/adapters/openai-models.ts';
import { resolveOpenAIHelper } from '../src/adapters/openai-api.ts';
import { defaultGeminiHelperRoot, resolveGeminiHelper } from '../src/adapters/gemini-api.ts';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const sourceRows = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory())
  .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  .sort();

function releaseSource(source: string, commit: string, installed: string) {
  assert.match(commit, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
  const git = (args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8', windowsHide: true });
  const tree = git(['rev-parse', `${commit}:v2`]).trim();
  const rows = git(['ls-tree', '-rz', commit, '--', 'v2']).split('\0').filter(Boolean);
  const files = new Map<string, string>();
  for (const row of rows) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(row);
    assert(match, 'Release source must contain only regular Git blobs.');
    const [, expected, name] = match;
    const file = path.join(installed, name);
    assert(fs.lstatSync(file).isFile(), `Expected regular source file: ${name}`);
    const bytes = fs.readFileSync(file);
    const oid = createHash(expected.length === 40 ? 'sha1' : 'sha256')
      .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(oid, expected, `Installed source differs from Git blob: ${name}`);
    files.set(name, digest(bytes));
  }
  assert(files.size > 0, 'Release source is empty.');
  const supervisor = /^v2\/worker-supervisor\/AgentCommons\.WorkerSupervisor\.(?:exe|dll|deps\.json|runtimeconfig\.json)$/;
  const actual = sourceRows(path.join(installed, 'v2')).map(name => 'v2/' + name)
    .filter(name => files.has(name) || !supervisor.test(name));
  assert.deepEqual(actual, [...files.keys()].sort(), 'Unexpected files in the installed v2 source tree.');
  return { tree, file_count: files.size, sha256: digest(JSON.stringify([...files.entries()].sort())) };
}

function helperIdentity(root: string, code: string, python?: string) {
  if (!fs.existsSync(path.join(root, 'run.py'))) return { present: false };
  const files = ['run.py', 'registry.json', 'requirements.txt', 'requirements.lock']
    .filter(name => fs.existsSync(path.join(root, name)))
    .concat(sourceRows(path.join(root, code)).filter(name => name.endsWith('.py')).map(name => code + '/' + name))
    .sort();
  const sources = files.map(name => [name, digest(fs.readFileSync(path.join(root, name)))]);
  let runtime: { python: string; packages: [string, string][] } | null = null;
  if (python) {
    const probe = 'import importlib.metadata as m,json,sys;print(json.dumps(dict(python=sys.version.split()[0],packages=sorted((d.metadata["Name"],d.version) for d in m.distributions() if d.metadata["Name"]))))';
    runtime = JSON.parse(execFileSync(python, ['-I', '-B', '-c', probe], { encoding: 'utf8', timeout: 15000, windowsHide: true }));
  }
  return { present: true, source_sha256: digest(JSON.stringify(sources)), file_count: files.length,
    python: runtime?.python ?? null, dependency_sha256: runtime ? digest(JSON.stringify(runtime.packages)) : null,
    sdk: runtime?.packages.find(([name]) => name.toLowerCase() === 'openai')?.[1] ?? null };
}

const [source, commit, installed, home] = process.argv.slice(2);
assert(source && commit && installed, 'Usage: release-evidence.ts SOURCE COMMIT RELEASE [DATA_HOME]');
const evidence = releaseSource(source, commit, installed);
const openai = home && defaultOpenAIHelperRoot(home);
const gemini = home && defaultGeminiHelperRoot(home);
const helpers = openai && gemini ? {
  openai: helperIdentity(openai, 'openai_capabilities', resolveOpenAIHelper(openai)?.file),
  gemini: helperIdentity(gemini, 'gemini_capabilities', resolveGeminiHelper(gemini)?.file),
} : undefined;
console.log(JSON.stringify({ source: evidence, ...(helpers ? { helpers } : {}) }));
