import { classifications } from './reconcile.js';

const NEEDS_CHECK = new Set(['unconfirmed-free', 'site-unknown', 'both-unknown',
  'platform-unknown']);

function criteria(row) {
  if (row.classification === 'false-free') return 'dispatch';
  if (row.classification === 'hidden-free') return 'publish';
  if (row.classification === 'wrong-restriction') return 'refresh';
  if (NEEDS_CHECK.has(row.classification)) return 'verify';
  return null;
}

function detail(row) {
  if (row.classification === 'platform-unknown') return 'publication-unconfirmed';
  if (row.classification === 'both-unknown') return 'controller-and-publication-unconfirmed';
  return row.site.reason;
}

function checkRange(report, from, to) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < report.period.from
    || to > report.period.to || from >= to) {
    throw new Error('质检窗口必须是报告内的非空整数区间');
  }
}

function compatible(port, connector) {
  return connector === 'all' || port.connector === connector;
}

function accumulate(row, duration, metrics) {
  metrics.classifications[row.classification] += duration;
  if (row.site.state === 'available') metrics.physicalAvailable += duration;
  if (row.platform.status === 'free') metrics.advertisedFree += duration;
  if (row.site.state !== 'unknown' && row.platform.status !== 'unknown') {
    metrics.jointlyObserved += duration;
  }
  if (row.platform.receipt?.sourceAssessment === 'supported') {
    metrics.supportedPublication += duration;
  }
}

export function qualityWindow(report, connector, from, to) {
  checkRange(report, from, to);
  if (!['ac', 'all', 'dc'].includes(connector)) {
    throw new Error('质检接口筛选须为 ac、dc 或 all');
  }
  const ports = report.ports.filter((port) => compatible(port, connector));
  const metrics = {
    portTime: ports.length * (to - from),
    physicalAvailable: 0,
    advertisedFree: 0,
    jointlyObserved: 0,
    supportedPublication: 0,
    classifications: Object.fromEntries(classifications.map((name) => [name, 0])),
  };
  const tasks = [];
  for (const port of ports) {
    for (const row of port.timeline) {
      const start = Math.max(from, row.from);
      const end = Math.min(to, row.to);
      if (start >= end) continue;
      accumulate(row, end - start, metrics);
      const category = criteria(row);
      if (category) {
        tasks.push({
          port: port.id,
          connector: port.connector,
          from: start,
          to: end,
          category,
          reason: detail(row),
          receipt: row.platform.receipt?.id ?? null,
          evidence: row.site.evidence,
        });
      }
    }
  }
  tasks.sort((a, b) => a.from - b.from
    || a.to - b.to || Number(a.port > b.port) - Number(a.port < b.port));
  return {
    station: report.station,
    connector,
    period: { from, to },
    ports: ports.map(({ id }) => id),
    metrics,
    tasks,
  };
}
