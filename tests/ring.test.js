import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { compileController, fileIdentity, makeStation, writeManifest } from '../fixtures/station.js';
import { loadManifest, parseManifest } from '../recorder/contract.js';
import { readRecorder } from '../recorder/coverage.js';
import { readSnapshot, ringHeader } from '../recorder/ring.js';

let work;
let executable;

before(async () => {
  work = await mkdtemp(join(tmpdir(), 'ring-tests-'));
  executable = compileController(join(work, 'native-controller'));
});
after(async () => {
  await rm(work, { force: true, recursive: true });
});
async function capture(label, mode = 'fault') {
  const directory = join(work, label);
  const manifest = await makeStation(executable, directory, mode);
  const early = join(directory, manifest.snapshots[0].file);
  const late = join(directory, manifest.snapshots.at(-1).file);
  return { directory, manifest, early, late };
}
async function recorder(input) {
  return readRecorder(input.directory, input.manifest);
}
const ports = new Set([1, 2]);

test('按真实原生内存槽布局与回绕恢复稳定序列', async () => {
  const input = await capture('roundtrip');
  const early = readSnapshot(await readFile(input.early), 'early', 17, ports);
  const late = readSnapshot(await readFile(input.late), 'late', 17, ports);
  assert.deepEqual([...early.records.keys()], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...late.records.keys()], [7, 8, 9, 10, 11, 12, 13, 14]);
  const fault = early.records.get(5);
  assert.deepEqual(fault, { sequence: 5, tick: 30, port: 1, bits: 21, fault: 44, availableAmps: 0,
    meterWatts: 0, session: 0, file: 'early', shaPosition: 200 });
  const occupied = early.records.get(6);
  assert.equal(occupied.port, 2);
  assert.equal(occupied.session, 39);
  assert.equal(occupied.meterWatts, 5000);
  assert.equal(late.records.get(9).shaPosition, 40);
  assert.equal(late.records.get(14).shaPosition, occupied.shaPosition);
  const { events, coverage } = await recorder(input);
  assert.equal(coverage.committed, 14);
  assert.equal(coverage.cursor, 14);
  assert.equal(coverage.missing, 0);
  assert.deepEqual(events.map(({ sequence }) => sequence), Array.from({ length: 14 }, (_, i) => i + 1));
});

test('写入中断产生明确缺口，可信副本补到时消除缺口但保留诊断', async () => {
  const torn = await capture('partial', 'torn');
  const read = await recorder(torn);
  assert.equal(read.coverage.missing, 1);
  assert.equal(read.coverage.committed, 13);
  assert.deepEqual(read.coverage.gaps, [{ first: 5, last: 5, from: 22, until: 35, previous: 4 }]);
  assert.equal(read.events[4].kind, 'gap');
  assert.deepEqual(read.coverage.unusableCopies, [
    { sequence: 5, position: 200, reason: 'torn-slot', file: 'segment-early.bin' },
  ]);
  const repaired = await capture('complete', 'repaired');
  const changed = await recorder(repaired);
  assert.equal(changed.coverage.missing, 0);
  assert.equal(changed.coverage.duplicates, 5);
  assert.equal(changed.records.get(5).file, 'segment-retry.bin');
  assert.equal(changed.records.get(5).fault, 44);
  assert.equal(changed.coverage.unusableCopies.length, 1);
});

test('缺少首份或最后一槽时独立报告真实覆盖', async () => {
  const first = await capture('start-lost');
  first.manifest.snapshots.shift();
  const coverage = (await recorder(first)).coverage;
  assert.deepEqual(coverage.gaps, [{ first: 1, last: 6, from: 0, until: 50, previous: null }]);
  assert.equal(coverage.missing, 6);
  const tail = await readFile(first.late);
  const pos = 40 + (14 - 1) % 8 * 40;
  tail.writeUInt32LE(27, pos);
  await writeFile(first.late, tail);
  first.manifest.snapshots[0] = await fileIdentity(first.late);
  const evidence = await recorder(first);
  assert.equal(evidence.coverage.missing, 7);
  assert.deepEqual(evidence.events.at(-1), {
    kind: 'gap', first: 14, last: 14, from: 81, until: null, previous: 13,
  });
});

test('两个已提交副本不同则拒绝并保留原声明', async () => {
  const input = await capture('conflicting', 'repaired');
  const changed = await readFile(input.early);
  const record = 40;
  changed.writeUInt16LE(21, record + 18);
  changed.writeUInt32LE(crc32(changed.subarray(record + 4, record + 32)), record + 32);
  await writeFile(input.early, changed);
  input.manifest.snapshots[0] = await fileIdentity(input.early);
  await assert.rejects(recorder(input), /内容不同的已提交环槽，序号 1/);
});

test('区分 ABI、截短、启动代际和环头不一致', async () => {
  const input = await capture('bad-header');
  const base = await readFile(input.early);
  assert.throws(() => ringHeader(base.subarray(0, 39), 'first', 17), /文件头无效/);
  assert.throws(() => ringHeader(base.subarray(0, base.length - 1), 'first', 17),
    /容量与文件长度不符/);
  assert.throws(() => ringHeader(base, 'first', 18), /启动代际/);
  const wrongABI = Buffer.from(base);
  wrongABI.writeUInt16LE(2, 4);
  assert.throws(() => ringHeader(wrongABI, 'first', 17), /ABI 不支持/);
  const inconsistent = Buffer.from(base);
  inconsistent.writeUInt32LE(11, 24);
  assert.throws(() => ringHeader(inconsistent, 'first', 17), /环头校验不符/);
  inconsistent.writeUInt32LE(crc32(inconsistent.subarray(0, 32)), 32);
  assert.throws(() => ringHeader(inconsistent, 'first', 17), /环头仍在写入/);
});

test('单槽算术域、CRC 与代际失配各保留原因', async () => {
  const input = await capture('bad-slots');
  const modified = await readFile(input.early);
  modified[40 + 18] ^= 1;
  const second = 80;
  modified.writeUInt16LE(31, second + 12);
  modified.writeUInt32LE(crc32(modified.subarray(second + 4, second + 32)), second + 32);
  const third = 120;
  modified.writeUInt32LE(20, third);
  modified.writeUInt32LE(20, third + 36);
  const result = readSnapshot(modified, 'modified.bin', 17, ports);
  assert.deepEqual(result.diagnostics, [
    { sequence: 1, position: 40, reason: 'slot-checksum' },
    { sequence: 2, position: 80, reason: 'slot-domain' },
    { sequence: 3, position: 120, reason: 'wrong-generation' },
  ]);
  assert.deepEqual([...result.records.keys()], [4, 5, 6]);
});

test('跨声明的物理重放不接受倒退或无末态覆盖', async () => {
  const input = await capture('bad-chronology');
  input.manifest.snapshots.reverse();
  await assert.rejects(recorder(input), /游标顺序互相矛盾/);
  input.manifest.snapshots.reverse();
  input.manifest.period.to = 101;
  await assert.rejects(recorder(input), /早于复盘时段终点/);
  input.manifest.period.to = 90;
  const late = await readFile(input.late);
  const seq7 = 40 + 6 * 40;
  late.writeUInt32LE(34, seq7 + 8);
  late.writeUInt32LE(crc32(late.subarray(seq7 + 4, seq7 + 32)), seq7 + 32);
  await writeFile(input.late, late);
  input.manifest.snapshots[1] = await fileIdentity(input.late);
  await assert.rejects(recorder(input), /时钟倒退，序号 7/);
});

test('声明核对同枪、文件引用和需要的整数范围', async () => {
  const { manifest } = await capture('contract');
  assert.equal(parseManifest(manifest).boot, 17);
  const samePort = structuredClone(manifest);
  samePort.ports[1].id = samePort.ports[0].id;
  assert.throws(() => parseManifest(samePort), /枪口编号重复/);
  const escape = structuredClone(manifest);
  escape.snapshots[0].file = '../segment.bin';
  assert.throws(() => parseManifest(escape), /包内普通小写文件名/);
  const duplicate = structuredClone(manifest);
  duplicate.gateway = duplicate.snapshots[0];
  assert.throws(() => parseManifest(duplicate), /来件重名/);
  const wrongIdle = structuredClone(manifest);
  wrongIdle.policy.idleConfirm = wrongIdle.policy.maxSilence;
  assert.throws(() => parseManifest(wrongIdle), /空闲确认时长/);
});

test('捕获材料的 SHA 变化、软链接与非法 UTF-8 各自拒绝', async () => {
  const input = await capture('identities');
  const bytes = await readFile(input.early);
  const changed = Buffer.from(bytes);
  changed[40] ^= 1;
  await writeFile(input.early, changed);
  await assert.rejects(recorder(input), /摘要与声明不符/);
  const outside = join(work, 'held.bin');
  await writeFile(outside, bytes);
  await rm(input.early);
  await symlink(outside, input.early);
  await assert.rejects(recorder(input), /限额内的普通文件/);
  const declaration = join(input.directory, 'manifest.json');
  await writeFile(declaration, Buffer.from([123, 255, 125]));
  await assert.rejects(loadManifest(input.directory), /不是 UTF-8/);
  await writeManifest(input.directory, input.manifest);
  assert.equal((await loadManifest(input.directory)).manifest.station, 'ring-rehearsal');
});
