import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../recorder/contract.js';

const source = fileURLToPath(new URL('./controller.c', import.meta.url));

export function compileController(output) {
  execFileSync('/usr/bin/gcc-12', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', output],
    { timeout: 10000 });
  return output;
}

export function offer(id, port, version, tick, status, sourceSequence) {
  return { kind: 'offer', id, port, version, tick, status, sourceSequence };
}

export function ack(id, tick, outcome = 'applied') {
  return { kind: 'ack', id, tick, outcome };
}

export function gatewayRows() {
  return [
    offer('a-free', 1, 1, 21, 'free', 3),
    offer('b-free', 2, 1, 23, 'free', 4),
    ack('a-free', 24),
    ack('b-free', 25),
    offer('a-delayed', 1, 2, 33, 'free', 3),
    offer('a-offline', 1, 3, 34, 'offline', 5),
    offer('b-busy', 2, 2, 36, 'busy', 6),
    ack('b-busy', 38),
    ack('a-offline', 39),
    ack('a-delayed', 40),
    offer('a-next', 1, 4, 62, 'free', 8),
    ack('a-next', 64),
    offer('b-next', 2, 3, 72, 'free', 10),
    ack('b-next', 74),
  ];
}

export async function fileIdentity(path) {
  const bytes = await readFile(path);
  return { file: basename(path), sha256: sha256(bytes) };
}

export async function writeGateway(directory, rows) {
  const path = join(directory, 'gateway.ndjson');
  const text = rows.map((row) => JSON.stringify(row)).join('\n');
  await writeFile(path, text ? text + '\n' : '');
  return fileIdentity(path);
}

export async function writeManifest(directory, manifest) {
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

export async function makeStation(executable, directory, mode = 'fault', rows = gatewayRows()) {
  await mkdir(directory, { recursive: true });
  const names = ['segment-early.bin', 'segment-retry.bin', 'segment-late.bin']
    .map((name) => join(directory, name));
  execFileSync(executable, [mode, ...names], { timeout: 5000 });
  const snapshots = await Promise.all(
    (mode === 'repaired' ? names : [names[0], names[2]]).map(fileIdentity));
  const manifest = {
    schema: 1,
    station: 'ring-rehearsal',
    boot: 17,
    period: { from: 10, to: 90 },
    ports: [
      { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
      { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
    ],
    snapshots,
    gateway: await writeGateway(directory, rows),
    policy: { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 },
  };
  await writeManifest(directory, manifest);
  return manifest;
}
