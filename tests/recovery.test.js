import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { compileController, makeStation, offer, ack, recoveryGatewayRows } from '../fixtures/station.js';
import { inspectBundle } from '../audit/inspection.js';
import { publishReport } from '../audit/report-file.js';
import { reviewRecovery } from '../audit/recovery.js';
import { main } from '../bin/station-audit.js';
import { analyzeRecoveryView } from '../station/recovery.js';
import { replayStation } from '../station/service-state.js';
import { GatewayReceipts, gatewayRows } from '../gateway/receipts.js';
import { flags } from '../recorder/ring.js';

let work;
let executable;
before(async () => {
  work = await mkdtemp(join(tmpdir(), 'recovery-tests-'));
  executable = compileController(join(work, 'controller'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

const RECOVERY_OPTIONS = {
  period: { from: 0, to: 160 },
  policy: { maxSilence: 30, idleConfirm: 12, publicLifetime: 60 },
  snapshotFiles: ['segment-early.bin', 'segment-retry.bin', 'segment-mid.bin', 'segment-late.bin'],
};

async function recoveryBundle(name = 'recovery') {
  const directory = join(work, name);
  await makeStation(executable, directory, 'recovery', recoveryGatewayRows(), RECOVERY_OPTIONS);
  const reportPath = join(work, `${name}-report.json`);
  const receipt = await publishReport(reportPath, await inspectBundle(directory));
  return { directory, reportPath, receipt };
}

function collect() {
  const chunks = [];
  return { chunks, stream: { write: (text) => chunks.push(text) } };
}

test('分阶段恢复：交接刻度复现有限说明，完整材料同时闭合三项业务核对', async () => {
  const { directory, reportPath } = await recoveryBundle('arc');

  const handover = await reviewRecovery(reportPath, directory, 64);
  assert.equal(handover.asOf, 64);
  const hv = handover.handover;
  const port = hv.ports.find((candidate) => candidate.id === 'north-dc');
  assert.equal(hv.checks.missingSegmentBlocksOpening.confirmed, true);
  assert.equal(hv.checks.existingSessionProtected.confirmed, true);
  assert.equal(hv.checks.stableObservationOpens.confirmed, false);
  assert.equal(port.intake.eligibility, 'blocked-gap');
  assert.equal(port.intake.site.evidence.firstMissing, 8);
  assert.deepEqual(port.intake.site.evidence.lastMissing, 8);
  assert.equal(port.sessions.length, 1);
  const session = port.sessions[0];
  assert.equal(session.session, 77);
  assert.equal(session.credential.independent, true);
  assert.equal(session.credential.liveFrames, 3);
  assert.equal(session.credential.spansFault, true);
  assert.equal(session.recoveryVerdict.verdict, 'continue');
  assert.equal(session.cutoffVerdict.verdict, 'continue');
  assert.equal(session.protectedFromRevocation, true);
  const busy = port.information.find((item) => item.id === 'rcv-session-busy');
  assert.equal(busy.class, 'session-continuation');
  assert.equal(busy.delivery, 'applied');
  assert.equal(busy.claimSupported, true);
  assert.equal(busy.effectiveAtCutoff, true);
  assert.deepEqual([busy.offerLine, busy.ackLine], [1, 2]);
  assert.deepEqual(busy.effectiveWindows, [{ from: 48, to: 64, status: 'busy' }]);
  const early = port.information.find((item) => item.id === 'rcv-free-early');
  assert.equal(early.class, 'new-intake-opening');
  assert.equal(early.delivery, 'rejected');
  assert.equal(early.effectiveAtCutoff, false);
  assert.equal(early.sourceAssessment, 'source-unproven');
  assert.deepEqual([early.offerLine, early.ackLine], [3, 4]);
  assert.ok(port.dutyNotes.some((note) => note.includes('不得中止或撤销该会话')));
  assert.ok(port.dutyNotes.some((note) => note.includes('blocked-gap')));

  const again = await reviewRecovery(reportPath, directory, 64);
  assert.deepEqual(again, handover);

  const full = await reviewRecovery(reportPath, directory);
  assert.equal(full.asOf, null);
  assert.equal(full.checks.missingSegmentBlocksOpening.confirmed, true);
  assert.equal(full.checks.existingSessionProtected.confirmed, true);
  assert.equal(full.checks.stableObservationOpens.confirmed, true);
  const fullPort = full.process.ports.find((candidate) => candidate.id === 'north-dc');
  assert.equal(fullPort.intake.eligibility, 'open');
  assert.equal(fullPort.intake.confirmation.confirmedAt, 114);
  assert.equal(fullPort.intake.confirmation.sinceSequence, 13);
  assert.equal(fullPort.intake.confirmation.observedDuration, 14);
  assert.equal(fullPort.episode.firstHealthy.sequence, 7);
  assert.equal(fullPort.episode.fault.code, 44);
  assert.equal(fullPort.episode.losses[0].reason, 'torn-slot');
  assert.equal(fullPort.episode.losses[0].repairedBy.sequence, 8);
  assert.equal(fullPort.episode.losses[0].repairedBy.file, 'segment-retry.bin');
  assert.equal(fullPort.sessions[0].credential.crossesCollectionLoss, true);
  assert.equal(fullPort.sessions[0].credential.liveFrames, 7);
  assert.equal(fullPort.sessions[0].cutoffVerdict.verdict, 'ended');
  assert.equal(fullPort.sessions[0].cutoffVerdict.endedAt, 114);
  const reopen = fullPort.information.find((item) => item.id === 'rcv-reopen-free');
  assert.equal(reopen.delivery, 'applied');
  assert.equal(reopen.claimSupported, true);
  assert.equal(reopen.effectiveAtCutoff, true);
  assert.deepEqual([reopen.offerLine, reopen.ackLine], [5, 6]);
  assert.deepEqual(reopen.effectiveWindows, [{ from: 118, to: 160, status: 'free' }]);
  const ac = full.process.ports.find((candidate) => candidate.id === 'south-ac');
  assert.equal(ac.intake.eligibility, 'open');
  assert.equal(ac.intake.confirmation.confirmedAt, 146);
  assert.equal(ac.information.find((item) => item.id === 'rcv-ac-free').effectiveAtCutoff, true);
  assert.equal(full.summary.recoveryEpisodes, 1);
  assert.equal(full.summary.sessionsEnded, 1);
  assert.equal(full.summary.unprovenAppliedPromises, 0);
});

test('recovery 命令经值班入口与别名返回同一 JSON，参数和材料错误以非零退出', async () => {
  const { directory, reportPath } = await recoveryBundle('cli');
  const out = collect();
  const code = await main(['recovery', reportPath, directory, '64'], out.stream, collect().stream);
  assert.equal(code, 0);
  const viaRecovery = JSON.parse(out.chunks.join(''));
  assert.equal(viaRecovery.handover.asOf, 64);

  for (const name of ['restore', 'handover', 'duty']) {
    const stream = collect();
    const aliasCode = await main([name, reportPath, directory, '64'], stream.stream, collect().stream);
    assert.equal(aliasCode, 0);
    assert.deepEqual(JSON.parse(stream.chunks.join('')), viaRecovery);
  }

  const badTick = collect();
  const errTick = collect();
  const badCode = await main(['recovery', reportPath, directory, '200'], badTick.stream, errTick.stream);
  assert.equal(badCode, 1);
  assert.match(errTick.chunks.join(''), /交接刻度/);

  const other = join(work, 'other');
  await makeStation(executable, other, 'fault');
  const mismatchErr = collect();
  const mismatchCode = await main(['recovery', reportPath, other], collect().stream, mismatchErr.stream);
  assert.equal(mismatchCode, 1);
  assert.match(mismatchErr.chunks.join(''), /采集声明不匹配/);

  const usage = collect();
  const helpCode = await main(['--help'], usage.stream, collect().stream);
  assert.equal(helpCode, 0);
  assert.match(usage.chunks.join(''), /recovery <报告路径> <采集包目录> \[交接刻度\]/);
});

test('已生效但依据不足的提前 free 回执会被阶段核对识别，且赶过会话 busy 回执', () => {
  const port = { index: 5, id: 'pump-dc', connector: 'dc', minimumAmps: 40 };
  const policy = { maxSilence: 20, idleConfirm: 8, publicLifetime: 24 };
  const manifest = { station: 'unit', boot: 1, period: { from: 0, to: 30 }, ports: [port], policy };
  const idleBits = flags.present | flags.enabled | flags.selfTest;
  const liveBits = flags.present | flags.plugged | flags.enabled | flags.energized;
  const slot = (sequence, tick, fields = {}) => ({
    kind: 'slot', sequence, tick, port: 5, bits: idleBits, availableAmps: 80,
    session: 0, meterWatts: 0, fault: 0, file: 'seg.bin',
    shaPosition: 40 + ((sequence - 1) % 8) * 40, ...fields,
  });
  const events = [
    slot(1, 5, { bits: liveBits, session: 77, meterWatts: 5000 }),
    slot(2, 12, { bits: liveBits, session: 77, meterWatts: 5200 }),
    slot(3, 18, { fault: 44, session: 77 }),
    slot(4, 24),
    { kind: 'gap', first: 5, last: 5, from: 24, until: null, previous: 4 },
  ];
  const replay = replayStation(events, manifest);
  const rowsInput = [
    offer('busy-s', 5, 1, 10, 'busy', 1),
    ack('busy-s', 12),
    offer('early-free', 5, 2, 25, 'free', 4),
    ack('early-free', 26),
  ];
  const gateway = new GatewayReceipts(manifest, replay.origins);
  for (const row of rowsInput) gateway.add(row);
  const finished = gateway.finish();
  const text = rowsInput.map((row) => JSON.stringify(row)).join('\n') + '\n';
  const rows = [...gatewayRows(text, new Set([5]))];
  const recorder = { events, records: new Map(), coverage: { unusableCopies: [] } };

  const view = analyzeRecoveryView({ manifest, recorder, replay, gateway: finished, rows, asOf: 30 });
  const target = view.ports[0];
  assert.equal(view.checks.missingSegmentBlocksOpening.confirmed, true);
  assert.equal(view.checks.existingSessionProtected.confirmed, true);
  assert.equal(view.checks.stableObservationOpens.confirmed, false);
  assert.equal(target.intake.eligibility, 'blocked-gap');
  assert.equal(target.sessions[0].cutoffVerdict.verdict, 'continue');
  const earlyFree = target.information.find((item) => item.id === 'early-free');
  assert.equal(earlyFree.delivery, 'applied');
  assert.equal(earlyFree.effectiveAtCutoff, true);
  assert.equal(earlyFree.claimSupported, false);
  assert.equal(earlyFree.sourceAssessment, 'source-unproven');
  assert.match(earlyFree.phaseAssessment, /^unprovable:/);
  const busy = target.information.find((item) => item.id === 'busy-s');
  assert.equal(busy.effectiveAtCutoff, false);
  assert.deepEqual(busy.effectiveWindows, [{ from: 12, to: 26, status: 'busy' }]);
  assert.ok(target.dutyNotes.some((note) => note.includes('缺失证据的开放承诺')));
});

test('只有单帧且无带电凭据的会话不获得继续资格，核对不把待核误当撤销依据', () => {
  const port = { index: 6, id: 'weak-dc', connector: 'dc', minimumAmps: 40 };
  const policy = { maxSilence: 20, idleConfirm: 8, publicLifetime: 24 };
  const manifest = { station: 'unit', boot: 1, period: { from: 0, to: 40 }, ports: [port], policy };
  const idleBits = flags.present | flags.enabled | flags.selfTest;
  const events = [
    { kind: 'slot', sequence: 1, tick: 6, port: 6, bits: idleBits, availableAmps: 80,
      session: 9, meterWatts: 0, fault: 0, file: 'seg.bin', shaPosition: 40 },
    { kind: 'slot', sequence: 2, tick: 14, port: 6, bits: idleBits, fault: 44,
      availableAmps: 0, session: 0, meterWatts: 0, file: 'seg.bin', shaPosition: 80 },
    { kind: 'slot', sequence: 3, tick: 22, port: 6, bits: idleBits, availableAmps: 80,
      session: 0, meterWatts: 0, fault: 0, file: 'seg.bin', shaPosition: 120 },
    { kind: 'gap', first: 4, last: 4, from: 22, until: null, previous: 3 },
  ];
  const replay = replayStation(events, manifest);
  const recorder = { events, records: new Map(), coverage: { unusableCopies: [] } };
  const view = analyzeRecoveryView({
    manifest, recorder, replay,
    gateway: { publications: [], diagnostics: {} },
    rows: [], asOf: 40,
  });
  const target = view.ports[0];
  assert.equal(target.sessions[0].credential.independent, false);
  assert.equal(target.sessions[0].recoveryVerdict.verdict, 'not-established');
  assert.equal(view.checks.existingSessionProtected.confirmed, false);
  assert.equal(view.checks.missingSegmentBlocksOpening.confirmed, true);
});

test('普通故障包（无恢复幕）也能被入口安全复盘而不产生虚构章节', async () => {
  const directory = join(work, 'baseline-fault');
  await makeStation(executable, directory, 'fault');
  const reportPath = join(work, 'baseline-fault-report.json');
  await publishReport(reportPath, await inspectBundle(directory));
  const result = await reviewRecovery(reportPath, directory);
  assert.equal(result.handover, null);
  assert.equal(result.process.ports.length, 2);
  for (const port of result.process.ports) {
    assert.ok(['open', 'occupied', 'blocked', 'blocked-gap', 'confirming', 'stale', 'unknown'].includes(
      port.intake.eligibility));
    assert.ok(Array.isArray(port.information));
    assert.ok(port.assertions.missingSegmentBlocksOpening);
  }
});
