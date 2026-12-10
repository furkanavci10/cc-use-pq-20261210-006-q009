import { readReport } from './report-file.js';
import { loadManifest, readDeclared, uint, utf8, MAX_GATEWAY } from '../recorder/contract.js';
import { readRecorder } from '../recorder/coverage.js';
import { replayStation } from '../station/service-state.js';
import { gatewayRows, readGateway } from '../gateway/receipts.js';
import { analyzeRecoveryView } from '../station/recovery.js';

async function materialView(directory, manifest, asOfTick) {
  const options = asOfTick === null ? {} : { asOfTick };
  const recorder = await readRecorder(directory, manifest, options);
  const viewPeriod = asOfTick === null
    ? manifest.period
    : { from: manifest.period.from, to: asOfTick };
  const viewManifest = { ...manifest, period: viewPeriod };
  const replay = replayStation(recorder.events, viewManifest);
  const gateway = await readGateway(directory, manifest, replay.origins, options);
  const bytes = await readDeclared(directory, manifest.gateway, MAX_GATEWAY);
  const ports = new Set(manifest.ports.map(({ index }) => index));
  const rows = [...gatewayRows(utf8(bytes, '发布回执'), ports, options)];
  return { recorder, replay, gateway, rows };
}

/**
 * 日常值班入口：冻结报告 + 原始采集包 -> 分阶段恢复核对。
 * asOfTick 为空时按完整时段复盘完整业务过程；给出交接刻度时，只使用该刻度前
 * 捕获的快照与 tick 不晚于刻度的网关行，复现上一班依据初步恢复作出的有限说明。
 * 同一报告、同一采集包、同一刻度重复运行结果完全一致。
 */
export async function reviewRecovery(reportFilename, rootDirectory, asOfTick = null) {
  const saved = await readReport(reportFilename);
  const report = saved.report;
  const { root, manifest, manifestHash } = await loadManifest(rootDirectory);
  if (manifestHash !== report.manifestSha256) {
    throw new Error('报告与选择的采集声明不匹配');
  }
  if (asOfTick !== null) {
    uint(asOfTick, report.period.from, report.period.to, '交接刻度');
  }

  const fullMaterials = await materialView(root, manifest, null);
  const process = analyzeRecoveryView({
    report,
    manifest,
    recorder: fullMaterials.recorder,
    replay: fullMaterials.replay,
    gateway: fullMaterials.gateway,
    rows: fullMaterials.rows,
    asOf: null,
  });

  let handover = null;
  if (asOfTick !== null) {
    const handoverMaterials = await materialView(root, manifest, asOfTick);
    const handoverManifest = {
      ...manifest,
      period: { from: manifest.period.from, to: asOfTick },
    };
    handover = analyzeRecoveryView({
      report,
      manifest: handoverManifest,
      recorder: handoverMaterials.recorder,
      replay: handoverMaterials.replay,
      gateway: handoverMaterials.gateway,
      rows: handoverMaterials.rows,
      asOf: asOfTick,
    });
  }

  return {
    command: 'recovery',
    station: report.station,
    boot: report.boot,
    reportSha256: saved.sha256,
    manifestSha256: manifestHash,
    period: report.period,
    policy: report.policy,
    asOf: asOfTick,
    checks: process.checks,
    summary: process.summary,
    process,
    handover,
    usage: {
      entry: 'npm start -- recovery <报告路径> <采集包目录> [交接刻度]',
      aliases: ['restore', 'handover', 'duty'],
      recheck: '同一命令带交接刻度可按当时证据复验上一班有限服务说明；verify 可重放整包核对报告摘要。',
    },
  };
}
