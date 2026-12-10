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

// 分阶段恢复 canonical 过程：
// 会话 77 的 busy 继续信息在交接刻度 64 前已采纳生效；
// 首个健康记录（seq7@58）之后的提前 free 请求（seq8 半写缺采）被回执拒绝；
// 稳定空闲确认（seq15@114）后的 reopen free 于 118 采纳；AC 枪另有独立开放链。
export function recoveryGatewayRows() {
  return [
    offer('rcv-session-busy', 1, 1, 46, 'busy', 5),
    ack('rcv-session-busy', 48),
    offer('rcv-free-early', 1, 2, 63, 'free', 7),
    ack('rcv-free-early', 64, 'rejected'),
    offer('rcv-reopen-free', 1, 3, 116, 'free', 15),
    ack('rcv-reopen-free', 118),
    offer('rcv-ac-free', 2, 1, 148, 'free', 20),
    ack('rcv-ac-free', 150),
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

export async function makeStation(executable, directory, mode = 'fault', rows = gatewayRows(), options = {}) {
  await mkdir(directory, { recursive: true });
  const fileNames = options.snapshotFiles
    ?? ['segment-early.bin', 'segment-retry.bin', 'segment-late.bin'];
  const paths = fileNames.map((name) => join(directory, name));
  execFileSync(executable, [mode, ...paths], { timeout: 5000 });
  const includeNames = options.includeSnapshots
    ?? (mode === 'repaired' || mode === 'recovery' ? fileNames : [fileNames[0], fileNames[2]]);
  const snapshots = await Promise.all(
    includeNames.map((name) => fileIdentity(join(directory, name))));
  const manifest = {
    schema: 1,
    station: options.station ?? 'ring-rehearsal',
    boot: 17,
    period: options.period ?? { from: 10, to: 90 },
    ports: [
      { index: 1, id: 'north-dc', connector: 'dc', minimumAmps: 40 },
      { index: 2, id: 'south-ac', connector: 'ac', minimumAmps: 16 },
    ],
    snapshots,
    gateway: await writeGateway(directory, rows),
    policy: options.policy ?? { maxSilence: 24, idleConfirm: 10, publicLifetime: 30 },
  };
  await writeManifest(directory, manifest);
  return manifest;
}
