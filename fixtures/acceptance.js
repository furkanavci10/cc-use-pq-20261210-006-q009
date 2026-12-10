import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileController, makeStation, recoveryGatewayRows } from './station.js';

function cli(...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const work = await mkdtemp(join(tmpdir(), 'station-availability-'));
try {
  const executable = compileController(join(work, 'controller'));
  const fault = join(work, 'fault');
  const torn = join(work, 'torn');
  const repaired = join(work, 'repaired');
  await makeStation(executable, fault, 'fault');
  await makeStation(executable, torn, 'torn');
  await makeStation(executable, repaired, 'repaired');
  const filename = join(work, 'report.json');
  const receipt = cli('audit', fault, filename);
  const visible = cli('explain', filename, 'north-dc', '31');
  assert.equal(visible.classification, 'false-free');
  assert.equal(visible.site.fault, 44);
  assert.equal(visible.site.evidence.sequence, 5);
  assert.equal(visible.platform.receipt.id, 'a-free');
  assert.equal(cli('explain', filename, 'north-dc', '40').platform.receipt.id, 'a-offline');
  assert.equal(cli('verify', filename, fault, receipt.sha256).replayed, true);
  const tornFile = join(work, 'torn-report.json');
  cli('audit', torn, tornFile);
  const unavailable = cli('explain', tornFile, 'north-dc', '31');
  assert.equal(unavailable.classification, 'unconfirmed-free');
  assert.equal(unavailable.site.evidence.firstMissing, 5);
  const recovered = cli('summary', repaired);
  assert.equal(recovered.controller.missing, 0);
  assert.equal(recovered.controller.unusableCopies[0].reason, 'torn-slot');

  // 分阶段恢复：同一原生包同时包含缺段阻开放、独立凭据会话受保护、稳定观察后开放。
  const recoveryDir = join(work, 'recovery');
  await makeStation(executable, recoveryDir, 'recovery', recoveryGatewayRows(), {
    period: { from: 0, to: 160 },
    policy: { maxSilence: 30, idleConfirm: 12, publicLifetime: 60 },
    snapshotFiles: ['segment-early.bin', 'segment-retry.bin', 'segment-mid.bin', 'segment-late.bin'],
  });
  const recoveryReport = join(work, 'recovery-report.json');
  const recoveryReceipt = cli('audit', recoveryDir, recoveryReport);
  const recoverySummary = cli('summary', recoveryDir);
  assert.equal(recoverySummary.controller.committed, 20);
  assert.equal(recoverySummary.controller.missing, 0);
  assert.equal(recoverySummary.controller.unusableCopies[0].reason, 'torn-slot');
  assert.equal(cli('verify', recoveryReport, recoveryDir, recoveryReceipt.sha256).replayed, true);

  const handover = cli('recovery', recoveryReport, recoveryDir, '64');
  const handoverView = handover.handover;
  const handoverPort = handoverView.ports.find((port) => port.id === 'north-dc');
  assert.equal(handover.asOf, 64);
  assert.equal(handoverView.checks.missingSegmentBlocksOpening.confirmed, true);
  assert.equal(handoverView.checks.existingSessionProtected.confirmed, true);
  assert.equal(handoverView.checks.stableObservationOpens.confirmed, false);
  assert.equal(handoverPort.intake.eligibility, 'blocked-gap');
  assert.equal(handoverPort.intake.site.evidence.firstMissing, 8);
  assert.equal(handoverPort.sessions[0].session, 77);
  assert.equal(handoverPort.sessions[0].credential.independent, true);
  assert.equal(handoverPort.sessions[0].cutoffVerdict.verdict, 'continue');
  const busyInfo = handoverPort.information.find((item) => item.id === 'rcv-session-busy');
  assert.equal(busyInfo.class, 'session-continuation');
  assert.equal(busyInfo.delivery, 'applied');
  assert.equal(busyInfo.effectiveAtCutoff, true);
  assert.deepEqual([busyInfo.offerLine, busyInfo.ackLine], [1, 2]);
  const earlyInfo = handoverPort.information.find((item) => item.id === 'rcv-free-early');
  assert.equal(earlyInfo.delivery, 'rejected');
  assert.equal(earlyInfo.effectiveAtCutoff, false);
  assert.equal(earlyInfo.sourceAssessment, 'source-unproven');
  assert.deepEqual([earlyInfo.offerLine, earlyInfo.ackLine], [3, 4]);
  // 别名入口与主入口同一结果；同一交接刻度重复复验完全一致。
  assert.deepEqual(cli('handover', recoveryReport, recoveryDir, '64'), handover);
  assert.deepEqual(cli('restore', recoveryReport, recoveryDir, '64'), handover);
  assert.deepEqual(cli('recovery', recoveryReport, recoveryDir, '64'), handover);

  const full = cli('recovery', recoveryReport, recoveryDir);
  assert.equal(full.checks.missingSegmentBlocksOpening.confirmed, true);
  assert.equal(full.checks.existingSessionProtected.confirmed, true);
  assert.equal(full.checks.stableObservationOpens.confirmed, true);
  const fullPort = full.process.ports.find((port) => port.id === 'north-dc');
  assert.equal(fullPort.intake.eligibility, 'open');
  assert.equal(fullPort.intake.confirmation.confirmedAt, 114);
  assert.equal(fullPort.episode.losses[0].repairedBy.file, 'segment-retry.bin');
  assert.equal(fullPort.sessions[0].credential.crossesCollectionLoss, true);
  assert.equal(fullPort.sessions[0].cutoffVerdict.verdict, 'ended');
  const reopenInfo = fullPort.information.find((item) => item.id === 'rcv-reopen-free');
  assert.equal(reopenInfo.delivery, 'applied');
  assert.equal(reopenInfo.claimSupported, true);
  assert.equal(reopenInfo.effectiveAtCutoff, true);
  assert.deepEqual([reopenInfo.offerLine, reopenInfo.ackLine], [5, 6]);
  const tracedOpen = cli('trace', recoveryReport, recoveryDir, 'north-dc', '114');
  assert.equal(tracedOpen.sources.frame.sequence, 15);
  assert.equal(tracedOpen.sources.idleSince.sequence, 13);

  console.log(JSON.stringify({
    confirmed: visible,
    uncertain: unavailable,
    recovered: { missing: recovered.controller.missing, candidates: recovered.controller.committed },
    verified: receipt.sha256,
    recovery: {
      handoverChecks: handoverView.checks,
      handoverIntake: handoverPort.intake.eligibility,
      session: handoverPort.sessions[0].session,
      fullChecks: full.checks,
      openedAt: fullPort.intake.confirmation.confirmedAt,
      report: recoveryReceipt.sha256,
    },
  }, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
