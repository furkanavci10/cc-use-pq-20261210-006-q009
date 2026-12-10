import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileController, gatewayRows, makeStation, writeManifest } from '../fixtures/station.js';
import { explain, inspectBundle } from '../audit/inspection.js';
import { qualityWindow } from '../audit/quality.js';
import { publishReport, readReport, verifyReport } from '../audit/report-file.js';
import { tracePoint } from '../audit/trace.js';
import { parseVisits, reviewVisits } from '../station/visits.js';
import { sha256 } from '../recorder/contract.js';

let work;
let executable;
before(async () => {
  work = await mkdtemp(join(tmpdir(), 'station-full-'));
  executable = compileController(join(work, 'controller'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

async function supplied(name, mode = 'fault', rows = gatewayRows()) {
  const directory = join(work, name);
  const manifest = await makeStation(executable, directory, mode, rows);
  return { directory, manifest, report: await inspectBundle(directory) };
}
function interval(report, tick, id = 'north-dc') {
  return explain(report, id, tick);
}
function cli(code, ...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, code, result.stderr);
  return code === 0 ? JSON.parse(result.stdout) : result.stderr;
}
function visit(id, selectedAt, arrivedAt, overrides = {}) {
  return { id, connector: 'dc', selectedPort: 'north-dc', seenReceipt: 'a-free',
    selectedAt, arrivedAt, ...overrides };
}
function ndjson(rows) {
  return Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

test('真实环槽、有效回执和对外误报在同一复盘中闭合', async () => {
  const { report, directory } = await supplied('close');
  assert.equal(report.station, 'ring-rehearsal');
  assert.equal(report.boot, 17);
  assert.equal(report.coverage.committed, 14);
  assert.equal(report.gateway.ignored, 1);
  const ready = interval(report, 24);
  assert.equal(ready.classification, 'matched');
  assert.equal(ready.site.sinceEvidence.sequence, 1);
  assert.equal(ready.platform.receipt.sourceAssessment, 'supported');
  const failed = interval(report, 30);
  assert.deepEqual([failed.from, failed.to, failed.classification], [30, 39, 'false-free']);
  assert.equal(failed.site.fault, 44);
  assert.equal(failed.platform.receipt.id, 'a-free');
  assert.equal(interval(report, 39).classification, 'matched');
  assert.equal(interval(report, 40).platform.receipt.id, 'a-offline');
  const ac = interval(report, 35, 'south-ac');
  assert.equal(ac.site.state, 'occupied');
  assert.equal(ac.classification, 'false-free');
  assert.equal(interval(report, 38, 'south-ac').platform.status, 'busy');
  assert.equal(report.ports[0].durations['false-free'], 9);
  assert.equal(report.ports[1].durations['false-free'], 3);
  const path = join(work, 'closed.json');
  const written = cli(0, 'audit', directory, path);
  assert.equal(cli(0, 'verify', path, directory, written.sha256).replayed, true);
  assert.equal(cli(0, 'explain', path, 'north-dc', '30').site.reason, 'controller-fault');
  assert.match(cli(1, 'explain', path, 'north-dc', '90'), /调查时点/);
});

test('只有不完整副本时保留待核，后到独立快照才能把误报坐实', async () => {
  const partial = await supplied('partial', 'torn');
  const complete = await supplied('recovered', 'repaired');
  assert.equal(partial.report.coverage.missing, 1);
  assert.equal(complete.report.coverage.missing, 0);
  assert.equal(partial.report.coverage.unusableCopies[0].reason, 'torn-slot');
  assert.equal(complete.report.coverage.unusableCopies[0].reason, 'torn-slot');
  const unknown = interval(partial.report, 31);
  assert.equal(unknown.classification, 'unconfirmed-free');
  assert.equal(unknown.site.evidence.firstMissing, 5);
  const confirmed = interval(complete.report, 31);
  assert.equal(confirmed.classification, 'false-free');
  assert.equal(confirmed.site.evidence.file, 'segment-retry.bin');
  assert.equal(confirmed.site.evidence.sequence, 5);
  assert.equal(interval(partial.report, 60).classification, 'hidden-free');
});

test('较新发布及回执缺席时，较旧回执仍可依时生效', async () => {
  const filtered = gatewayRows().filter(({ id }) => id !== 'a-offline');
  const { report } = await supplied('without-offline', 'fault', filtered);
  assert.equal(interval(report, 39).platform.receipt.id, 'a-free');
  assert.equal(interval(report, 40).platform.receipt.id, 'a-delayed');
  assert.equal(interval(report, 54).classification, 'unconfirmed-free');
  assert.equal(interval(report, 63).classification, 'platform-unknown');
  assert.equal(interval(report, 64).platform.receipt.id, 'a-next');
  assert.equal(report.gateway.ignored, 0);
  assert.equal(interval(report, 41).site.state, 'blocked');
});

test('质检只累计选定接口和交叠时段，班组能区分派工和补证', async () => {
  const { report } = await supplied('quality', 'torn');
  const window = qualityWindow(report, 'dc', 24, 42);
  assert.equal(window.metrics.portTime, 18);
  assert.equal(window.metrics.classifications['unconfirmed-free'], 15);
  assert.equal(window.metrics.classifications['site-unknown'], 3);
  assert.equal(window.metrics.advertisedFree, 15);
  assert.equal(window.metrics.jointlyObserved, 0);
  assert.equal(window.metrics.physicalAvailable, 0);
  assert.deepEqual(window.ports, ['north-dc']);
  assert.equal(window.tasks[0].category, 'verify');
  const complete = (await supplied('quality-confirmed')).report;
  const result = qualityWindow(complete, 'all', 32, 38);
  assert.equal(result.metrics.portTime, 12);
  assert.equal(result.metrics.classifications['false-free'], 9);
  assert.deepEqual(new Set(result.tasks.filter(({ category }) => category === 'dispatch').map(({ port }) => port)),
    new Set(['north-dc', 'south-ac']));
  assert.throws(() => qualityWindow(report, 'all', 9, 25), /报告内/);
  assert.throws(() => qualityWindow(report, 'unknown', 20, 25), /接口筛选/);
});

test('按报告和原件查见实际槽以及真正作用的发布行', async () => {
  const { report, directory } = await supplied('trace');
  const outcome = await tracePoint(report, directory, 'north-dc', 31);
  assert.equal(outcome.sources.frame.slotOffset, 200);
  assert.equal(outcome.sources.frame.fault, 44);
  assert.equal(outcome.sources.idleSince, null);
  assert.equal(outcome.sources.publication.offer.line, 1);
  assert.equal(outcome.sources.publication.ack.line, 3);
  const earlier = await tracePoint(report, directory, 'north-dc', 25);
  assert.equal(earlier.sources.frame.sequence, 3);
  assert.equal(earlier.sources.idleSince.sequence, 1);
  const later = await tracePoint(report, directory, 'north-dc', 40);
  assert.equal(later.sources.publication.ack.message.id, 'a-offline');
  const torn = await supplied('trace-torn', 'torn');
  await assert.rejects(tracePoint(report, torn.directory, 'north-dc', 31), /采集声明不匹配/);
  assert.deepEqual((await tracePoint(torn.report, torn.directory, 'north-dc', 31)).sources.frame,
    { missing: { first: 5, last: 5 } });
});

test('同 report 可并发写入同内容，拒绝替换且保留中断暂存无影响', async () => {
  const { report, directory, manifest } = await supplied('durable');
  const reportPath = join(work, 'durable-report.json');
  await writeFile(join(work, '.pending-rehearsal'), 'interruption');
  const outcomes = await Promise.all([publishReport(reportPath, report), publishReport(reportPath, report)]);
  assert.deepEqual(outcomes[0], outcomes[1]);
  const changed = (await supplied('durable-other', 'nominal')).report;
  await assert.rejects(publishReport(reportPath, changed), /已知摘要/);
  assert.equal((await readReport(reportPath)).sha256, outcomes[0].sha256);
  assert.deepEqual((await readdir(work)).filter((name) => name.startsWith('.pending-')),
    ['.pending-rehearsal']);
  manifest.policy.idleConfirm = 12;
  await writeManifest(directory, manifest);
  await assert.rejects(verifyReport(reportPath, directory), /重新复盘得到的结果不同/);
});

test('报告明细、汇总或外部摘要任一矛盾不得误认为已复验', async () => {
  const { report } = await supplied('mutations');
  const path = join(work, 'report-check.json');
  const accepted = await publishReport(path, report);
  await assert.rejects(readReport(path, '0'.repeat(64)), /不匹配接收方/);
  const raw = JSON.parse(await readFile(path, 'utf8'));
  raw.report.ports[0].durations.matched++;
  raw.sha256 = sha256(Buffer.from(JSON.stringify(raw.report)));
  await writeFile(path, JSON.stringify(raw));
  await assert.rejects(readReport(path), /汇总数值与明细/);
  raw.report.ports[0].durations.matched--;
  const changed = raw.report.ports[0].timeline.find(({ classification }) => classification === 'false-free');
  changed.classification = 'matched';
  raw.sha256 = sha256(Buffer.from(JSON.stringify(raw.report)));
  await writeFile(path, JSON.stringify(raw));
  await assert.rejects(readReport(path), /影响分类/);
  assert.match(accepted.sha256, /^[a-f0-9]{64}$/);
});

test('到场复盘区分导航时已误报、途中损失、到场可服务与证据未知', async () => {
  const { report } = await supplied('visits');
  const complete = [
    visit('misdirected', 32, 35),
    visit('lost', 26, 31),
    visit('corrected', 26, 41),
    visit('served', 25, 27),
    visit('wrong', 25, 27, { connector: 'ac' }),
    visit('no-source', 25, 27, { seenReceipt: 'never' }),
    visit('outside', 25, 90),
    visit('missing', 25, 30, { selectedPort: 'unknown-port' }),
  ];
  const input = parseVisits(ndjson([...complete, complete[0]]));
  const result = reviewVisits(report, input);
  assert.deepEqual(result.counts, { misdirected: 1, 'lost-en-route': 2, served: 1,
    'connector-mismatch': 1, undetermined: 3 });
  assert.equal(result.retries, 1);
  assert.equal(result.results[1].reason, 'public-state-still-free');
  assert.equal(result.results[2].reason, 'public-state-already-corrected');
  assert.equal(result.results[3].selected.receipt, 'a-free');
  assert.equal(result.results[4].arrival.site, 'available');
  assert.deepEqual(result.results[4].alternatives.map(({ port }) => port), ['south-ac']);
  assert.equal(result.results[5].reason, 'navigation-receipt-unverified');
  assert.equal(result.results[6].reason, 'outside-audit-period');
  assert.equal(result.results[7].reason, 'unknown-port');
  const torn = await supplied('visits-uncertain', 'torn');
  const notKnown = reviewVisits(torn.report, { visits: [complete[0]], retries: 0 });
  assert.equal(notKnown.results[0].outcome, 'undetermined');
  assert.equal(notKnown.results[0].reason, 'unproven-site-state');
});

test('到场重放输入与摘要边界通过普通命令办理', async () => {
  const { directory } = await supplied('visits-cli');
  const reportPath = join(work, 'visits-report.json');
  const visitPath = join(work, 'site-visits.ndjson');
  cli(0, 'audit', directory, reportPath);
  await writeFile(visitPath, ndjson([visit('route', 25, 34)]));
  const result = cli(0, 'visits', reportPath, visitPath);
  assert.equal(result.results[0].outcome, 'lost-en-route');
  assert.equal(cli(0, 'trace', reportPath, directory, 'north-dc', '34').sources.frame.fault, 44);
  assert.equal(cli(0, 'quality', reportPath, 'dc', '30', '39').metrics.classifications['false-free'], 9);
  assert.throws(() => parseVisits(ndjson([visit('same', 25, 26), visit('same', 26, 27)])),
    /对应不同的行程事实/);
  assert.throws(() => parseVisits(ndjson([visit('late', 28, 27)])), /到场时间/);
  await writeFile(visitPath, 'malformed\n');
  assert.match(cli(1, 'visits', reportPath, visitPath), /第 1 行不是有效 JSON/);
});
