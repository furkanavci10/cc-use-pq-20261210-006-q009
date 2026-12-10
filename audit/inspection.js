import { loadManifest, uint } from '../recorder/contract.js';
import { readRecorder } from '../recorder/coverage.js';
import { readGateway } from '../gateway/receipts.js';
import { publicTimelines } from '../gateway/visibility.js';
import { replayStation } from '../station/service-state.js';
import { connectorTotals, durations, mismatchEpisodes, reconcile, seek } from './reconcile.js';

export async function inspectBundle(directory) {
  const { root, manifest, manifestHash } = await loadManifest(directory);
  const { events, coverage } = await readRecorder(root, manifest);
  const { origins, ports: observed } = replayStation(events, manifest);
  const gateway = await readGateway(root, manifest, origins);
  const visible = publicTimelines(gateway.publications, manifest.ports, manifest.period);
  const ports = [...manifest.ports].sort((a, b) => a.index - b.index).map((port) => {
    const timeline = reconcile(observed.get(port.index), visible.get(port.index), manifest.period);
    return {
      ...port,
      durations: durations(timeline),
      episodes: mismatchEpisodes(timeline),
      timeline,
    };
  });
  return {
    schema: 1,
    station: manifest.station,
    boot: manifest.boot,
    period: manifest.period,
    policy: manifest.policy,
    manifestSha256: manifestHash,
    coverage,
    gateway: { sha256: gateway.sha256, ...gateway.diagnostics },
    connectorSummary: connectorTotals(ports),
    ports,
  };
}

export function explain(report, portId, tick) {
  uint(tick, report.period.from, report.period.to - 1, '调查时点');
  const port = report.ports.find((candidate) => candidate.id === portId);
  if (!port) {
    throw new Error('调查枪口不属于这份报告');
  }
  const interval = seek(port.timeline, tick);
  if (!interval) {
    throw new Error('报告未覆盖该调查时点');
  }
  return {
    station: report.station,
    port: port.id,
    connector: port.connector,
    tick,
    ...interval,
  };
}

