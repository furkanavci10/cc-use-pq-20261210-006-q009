import { MAX_FILE, MAX_GATEWAY, loadManifest, readDeclared, utf8 } from '../recorder/contract.js';
import { readSnapshot } from '../recorder/ring.js';
import { captureReceipt } from '../gateway/receipts.js';
import { explain } from './inspection.js';

function physicalRow(record, reference, index) {
  if (!record || record.shaPosition !== reference.offset || record.tick !== reference.tick
      || record.port !== index) {
    throw new Error('报告中的控制器帧与声明来件的实际槽不符');
  }
  return {
    sequence: record.sequence,
    tick: record.tick,
    port: record.port,
    slotOffset: record.shaPosition,
    flags: record.bits,
    fault: record.fault,
    availableAmps: record.availableAmps,
    session: record.session,
    meterWatts: record.meterWatts,
  };
}

class CapturedMaterials {
  constructor(root, manifest, expected) {
    this.root = root;
    this.manifest = manifest;
    this.expected = expected;
    this.native = new Map();
    this.allowed = new Set(manifest.ports.map(({ index }) => index));
  }

  async frame(reference, index) {
    if (!reference) return null;
    if (reference.firstMissing !== undefined) {
      const matching = this.expected.coverage.gaps.some((gap) =>
        gap.first === reference.firstMissing && gap.last === reference.lastMissing);
      if (!matching) {
        throw new Error('报告中的缺采证据与覆盖声明不符');
      }
      return { missing: { first: reference.firstMissing, last: reference.lastMissing } };
    }
    let snapshot = this.native.get(reference.file);
    if (!snapshot) {
      const descriptor = this.manifest.snapshots.find((row) => row.file === reference.file);
      if (!descriptor) {
        throw new Error('报告中的控制器帧引用未声明快照');
      }
      const bytes = await readDeclared(this.root, descriptor, MAX_FILE);
      snapshot = readSnapshot(bytes, descriptor.file, this.manifest.boot, this.allowed);
      this.native.set(reference.file, snapshot);
    }
    return physicalRow(snapshot.records.get(reference.sequence), reference, index);
  }

  async receipt(reference, port) {
    if (!reference) return null;
    const bytes = await readDeclared(this.root, this.manifest.gateway, MAX_GATEWAY);
    const records = captureReceipt(utf8(bytes, '发布回执'), this.allowed, reference.id);
    const { offer, ack } = records;
    if (!offer || !ack || ack.message.outcome !== 'applied' || offer.message.port !== port
        || offer.message.tick !== reference.issued || ack.message.tick !== reference.applied
        || offer.message.version !== reference.version
        || offer.message.sourceSequence !== reference.sourceSequence) {
      throw new Error('报告中的回执引用与原始发布记录不符');
    }
    return records;
  }
}

export async function tracePoint(report, directory, portId, tick) {
  const point = explain(report, portId, tick);
  const { root, manifest, manifestHash } = await loadManifest(directory);
  if (manifestHash !== report.manifestSha256) {
    throw new Error('报告与选择的采集声明不匹配');
  }
  const port = manifest.ports.find(({ id }) => id === portId);
  if (!port) {
    throw new Error('报告中的枪口未在采集声明中登记');
  }
  const sources = new CapturedMaterials(root, manifest, report);
  const [frame, prior, publication] = await Promise.all([
    sources.frame(point.site.evidence, port.index),
    sources.frame(point.site.sinceEvidence, port.index),
    sources.receipt(point.platform.receipt, port.index),
  ]);
  if (publication && publication.offer.message.status !== point.platform.status) {
    throw new Error('报告的公开状态与发布请求不符');
  }
  return {
    ...point,
    sources: {
      frame,
      idleSince: prior,
      publication,
    },
  };
}
