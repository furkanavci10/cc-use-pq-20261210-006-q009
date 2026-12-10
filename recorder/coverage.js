import { MAX_FILE, readDeclared } from './contract.js';
import { readSnapshot } from './ring.js';

function equivalent(left, right) {
  const keys = ['tick', 'port', 'bits', 'fault', 'availableAmps', 'session', 'meterWatts'];
  return keys.every((key) => left[key] === right[key]);
}

function assemble(snapshots) {
  const records = new Map();
  const diagnostics = [];
  let duplicates = 0;
  let previous = { cursor: 0, captureTick: 0 };
  for (const snapshot of snapshots) {
    if (snapshot.captureTick < previous.captureTick || snapshot.cursor < previous.cursor) {
      throw new Error('快照时间与写入游标顺序互相矛盾');
    }
    for (const issue of snapshot.diagnostics) {
      diagnostics.push({ ...issue, file: snapshot.file });
    }
    for (const event of snapshot.records.values()) {
      const found = records.get(event.sequence);
      if (!found) {
        records.set(event.sequence, event);
        continue;
      }
      if (!equivalent(found, event)) {
        throw new Error(`有两份内容不同的已提交环槽，序号 ${event.sequence}`);
      }
      duplicates++;
    }
    previous = snapshot;
  }
  const order = [...records.values()].sort((a, b) => a.sequence - b.sequence);
  return { records, order, diagnostics, duplicates };
}

function gapsAndReplay(order, cursor) {
  const events = [];
  const gaps = [];
  let sequence = 1;
  let previousTick = 0;
  let prior = null;
  function addGap(last, until) {
    const gap = {
      kind: 'gap',
      first: sequence,
      last,
      from: previousTick,
      until,
      previous: prior,
    };
    gaps.push(gap);
    events.push(gap);
  }
  for (const event of order) {
    if (event.tick < previousTick) {
      throw new Error(`已提交控制器帧出现时钟倒退，序号 ${event.sequence}`);
    }
    if (event.sequence > sequence) {
      addGap(event.sequence - 1, event.tick);
    }
    events.push({ kind: 'slot', ...event });
    sequence = event.sequence + 1;
    previousTick = event.tick;
    prior = event.sequence;
  }
  if (sequence <= cursor) {
    addGap(cursor, null);
  }
  return { events, gaps };
}

export async function readRecorder(root, manifest) {
  const ports = new Set(manifest.ports.map(({ index }) => index));
  const snapshots = [];
  let capacity;
  for (const descriptor of manifest.snapshots) {
    const bytes = await readDeclared(root, descriptor, MAX_FILE);
    const snapshot = readSnapshot(bytes, descriptor.file, manifest.boot, ports);
    capacity ??= snapshot.capacity;
    if (snapshot.capacity !== capacity) {
      throw new Error('同一次控制器启动的环容量发生变化');
    }
    snapshots.push({ ...snapshot, sha256: descriptor.sha256 });
  }
  const last = snapshots.at(-1);
  const { records, order, diagnostics, duplicates } = assemble(snapshots);
  if (last.captureTick < manifest.period.to) {
    throw new Error('最后一次环快照早于复盘时段终点');
  }
  const { events, gaps } = gapsAndReplay(order, last.cursor);
  return {
    events,
    records,
    coverage: {
      cursor: last.cursor,
      captureTick: last.captureTick,
      committed: records.size,
      duplicates,
      missing: last.cursor - records.size,
      gaps: gaps.map(({ kind, ...gap }) => gap),
      snapshots: snapshots.map(({ file, cursor, captureTick, sha256 }) => ({
        file, cursor, captureTick, sha256,
      })),
      unusableCopies: diagnostics,
    },
  };
}
