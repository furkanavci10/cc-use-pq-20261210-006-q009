import { id, json, MAX_TICK, record, uint, utf8 } from '../recorder/contract.js';
import { seek } from '../audit/reconcile.js';

const LIMIT = 4096;
const CONNECTORS = new Set(['ac', 'dc']);

function fromLine(line, number) {
  const value = json(line, `到场记录第 ${number} 行`);
  record(value, ['id', 'connector', 'selectedPort', 'seenReceipt', 'selectedAt', 'arrivedAt'],
    '车辆到场记录');
  id(value.id, '到场');
  id(value.selectedPort, '导航枪口');
  if (!CONNECTORS.has(value.connector)) {
    throw new Error('到场记录的需求接口未知');
  }
  if (value.seenReceipt !== null) {
    id(value.seenReceipt, '导航回执');
  }
  uint(value.selectedAt, 0, MAX_TICK, '导航选择时间');
  uint(value.arrivedAt, value.selectedAt, MAX_TICK, '车辆到场时间');
  return value;
}

export function parseVisits(bytes) {
  const rows = utf8(bytes, '导航和到场记录').split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (rows.length > LIMIT) {
    throw new Error('到场记录数量超过单次复盘上限');
  }
  const records = new Map();
  let retries = 0;
  for (const [index, line] of rows.entries()) {
    const value = fromLine(line, index + 1);
    const previous = records.get(value.id);
    if (!previous) {
      records.set(value.id, value);
      continue;
    }
    if (Object.keys(value).some((key) => value[key] !== previous[key])) {
      throw new Error(`到场标识 ${value.id} 对应不同的行程事实`);
    }
    retries++;
  }
  return { visits: [...records.values()], retries };
}

function compact(row) {
  return row && {
    from: row.from,
    to: row.to,
    site: row.site.state,
    observation: row.site.evidence,
    reason: row.site.reason,
    platform: row.platform.status,
    receipt: row.platform.receipt?.id ?? null,
    classification: row.classification,
  };
}

function disqualifies(row) {
  return row.site.state === 'occupied' || row.site.state === 'blocked';
}

function visitOutcome(visit, port, first, arrival) {
  if (!port) return ['undetermined', 'unknown-port'];
  if (visit.connector !== port.connector) return ['connector-mismatch', 'connector-mismatch'];
  if (!first || !arrival) return ['undetermined', 'outside-audit-period'];
  if (first.platform.status !== 'free' || first.platform.receipt?.id !== visit.seenReceipt) {
    return ['undetermined', 'navigation-receipt-unverified'];
  }
  if (first.site.state === 'unknown' || arrival.site.state === 'unknown') {
    return ['undetermined', 'unproven-site-state'];
  }
  if (!disqualifies(arrival)) {
    return ['served', 'port-usable-at-arrival'];
  }
  if (disqualifies(first)) {
    return ['misdirected', 'not-usable-at-selection'];
  }
  if (arrival.platform.status === 'free') {
    return ['lost-en-route', 'public-state-still-free'];
  }
  return ['lost-en-route', 'public-state-already-corrected'];
}

function alternatives(visit, ports, report, selected) {
  if (visit.arrivedAt < report.period.from || visit.arrivedAt >= report.period.to) {
    return [];
  }
  return ports
    .filter(({ id, connector }) => id !== selected?.id && connector === visit.connector)
    .map((port) => ({ port, row: seek(port.timeline, visit.arrivedAt) }))
    .filter(({ row }) => row?.site.state === 'available')
    .map(({ port, row }) => ({
      port: port.id,
      visible: row.platform.status === 'free',
      observation: row.site.evidence,
    }));
}

export function reviewVisits(report, input) {
  const ports = new Map(report.ports.map((port) => [port.id, port]));
  const options = [...ports.values()];
  const totals = {};
  const results = input.visits.map((visit) => {
    const port = ports.get(visit.selectedPort);
    const first = port ? seek(port.timeline, visit.selectedAt) : null;
    const last = port ? seek(port.timeline, visit.arrivedAt) : null;
    const [decision, reason] = visitOutcome(visit, port, first, last);
    totals[decision] = (totals[decision] ?? 0) + 1;
    return {
      id: visit.id,
      port: visit.selectedPort,
      connector: visit.connector,
      selectedAt: visit.selectedAt,
      arrivedAt: visit.arrivedAt,
      outcome: decision,
      reason,
      selected: compact(first),
      arrival: compact(last),
      alternatives: decision === 'served' ? [] : alternatives(visit, options, report, port),
    };
  });
  return {
    station: report.station,
    period: report.period,
    counts: totals,
    retries: input.retries,
    results,
  };
}
