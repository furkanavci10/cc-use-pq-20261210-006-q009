import { MAX_GATEWAY, MAX_TICK, id, json, readDeclared, record, uint, utf8 } from '../recorder/contract.js';

const MAX_LINES = 8192;
const STATUS = new Set(['free', 'busy', 'offline']);

function proposal(line, ports) {
  record(line, ['kind', 'id', 'port', 'version', 'tick', 'status', 'sourceSequence'], '发布请求');
  id(line.id, '发布请求');
  if (!ports.has(line.port) || !STATUS.has(line.status)) {
    throw new Error('发布请求引用未知枪口或状态');
  }
  uint(line.version, 1, MAX_TICK, '发布版本');
  uint(line.tick, 0, MAX_TICK, '请求时间');
  uint(line.sourceSequence, 1, 0x7ffffffe, '引用的帧序号');
  return line;
}

function acknowledgement(line) {
  record(line, ['kind', 'id', 'tick', 'outcome'], '发布回执');
  id(line.id, '发布回执');
  uint(line.tick, 0, MAX_TICK, '回执时间');
  if (!['applied', 'rejected'].includes(line.outcome)) {
    throw new Error('发布回执状态无效');
  }
  return line;
}

export function* gatewayRows(text, portIds, options = {}) {
  const asOfTick = Number.isInteger(options.asOfTick) ? options.asOfTick : null;
  const lines = text.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  if (lines.length > MAX_LINES) {
    throw new Error('发布记录数量超限');
  }
  for (const [index, line] of lines.entries()) {
    const row = json(line, `发布记录第 ${index + 1} 行`);
    // 交接刻度重放时，刻度之后才出现的网关行在当时并不存在。
    if (asOfTick !== null && Number.isInteger(row?.tick) && row.tick > asOfTick) {
      continue;
    }
    if (row?.kind === 'offer') {
      yield { message: proposal(row, portIds), line: index + 1 };
    } else if (row?.kind === 'ack') {
      yield { message: acknowledgement(row), line: index + 1 };
    } else {
      throw new Error(`发布记录第 ${index + 1} 行类别不支持`);
    }
  }
}

function rows(text, portIds) {
  return gatewayRows(text, portIds);
}

export function statusAtOffer(offer, origins, maxSilence) {
  const origin = origins.get(offer.sourceSequence);
  if (!origin) return 'source-unavailable';
  if (origin.port !== offer.port) return 'source-port-mismatch';
  if (origin.tick > offer.tick) return 'source-in-future';
  if (origin.tick + maxSilence <= offer.tick) return 'source-expired';
  if (origin.state === 'unknown') return 'source-unproven';
  const expected = { available: 'free', occupied: 'busy', blocked: 'offline' };
  return expected[origin.state] === offer.status ? 'supported' : 'status-mismatch';
}

export class GatewayReceipts {
  #latestOffer = new Map();
  #applied = new Map();
  #offers = new Map();
  #receipts = new Map();
  #statuses = [];
  #lastTick = 0;
  #retries = 0;
  #ignored = 0;
  #rejected = 0;
  #lifetime;
  #maxSilence;
  #origins;
  #period;

  constructor(manifest, origins) {
    this.#lifetime = manifest.policy.publicLifetime;
    this.#maxSilence = manifest.policy.maxSilence;
    this.#origins = origins;
    this.#period = manifest.period;
  }

  #repeat(row, prior) {
    if (!prior) {
      return false;
    }
    if (JSON.stringify(row) !== JSON.stringify(prior)) {
      const keys = Object.keys(row);
      if (keys.some((key) => row[key] !== prior[key])) {
        throw new Error(`重复消息 ${row.id} 的字段不同`);
      }
    }
    this.#retries++;
    return true;
  }

  add(row) {
    if (row.tick > this.#period.to) {
      throw new Error(`网关记录 ${row.id} 超出复盘截止点`);
    }
    if (row.kind === 'offer' && this.#repeat(row, this.#offers.get(row.id))) {
      return;
    }
    if (row.kind === 'ack' && this.#repeat(row, this.#receipts.get(row.id))) {
      return;
    }
    if (row.tick < this.#lastTick) {
      throw new Error(`网关时钟倒退，请求 ${row.id}`);
    }
    this.#lastTick = row.tick;
    if (row.kind === 'offer') {
      this.#offer(row);
    } else {
      this.#ack(row);
    }
  }

  #offer(row) {
    const previous = this.#latestOffer.get(row.port) ?? 0;
    if (row.version <= previous) {
      throw new Error(`枪口 ${row.port} 的发布版本未递增`);
    }
    this.#latestOffer.set(row.port, row.version);
    this.#offers.set(row.id, row);
  }

  #ack(row) {
    const offer = this.#offers.get(row.id);
    if (!offer || row.tick < offer.tick) {
      throw new Error(`回执 ${row.id} 查不到此前的发布请求`);
    }
    this.#receipts.set(row.id, row);
    if (row.outcome === 'rejected') {
      this.#rejected++;
      return;
    }
    const current = this.#applied.get(offer.port) ?? 0;
    if (offer.version <= current || row.tick >= offer.tick + this.#lifetime) {
      this.#ignored++;
      return;
    }
    this.#applied.set(offer.port, offer.version);
    this.#statuses.push({
      port: offer.port,
      id: offer.id,
      version: offer.version,
      status: offer.status,
      issued: offer.tick,
      applied: row.tick,
      expires: offer.tick + this.#lifetime,
      sourceSequence: offer.sourceSequence,
      sourceAssessment: statusAtOffer(offer, this.#origins, this.#maxSilence),
    });
  }

  finish() {
    return {
      publications: this.#statuses,
      diagnostics: {
        requests: this.#offers.size,
        received: this.#receipts.size,
        retries: this.#retries,
        rejected: this.#rejected,
        ignored: this.#ignored,
        pending: this.#offers.size - this.#receipts.size,
      },
    };
  }
}

export function captureReceipt(text, ports, receiptId) {
  const records = { offer: null, ack: null };
  for (const row of rows(text, ports)) {
    const { message } = row;
    if (message.id === receiptId) {
      const previous = records[message.kind];
      if (previous && Object.keys(message).some((key) => previous.message[key] !== message[key])) {
        throw new Error('原始发布记录同名且内容不一致');
      }
      records[message.kind] ??= row;
    }
  }
  return records;
}

export async function readGateway(root, manifest, origins, options = {}) {
  const bytes = await readDeclared(root, manifest.gateway, MAX_GATEWAY);
  const gateway = new GatewayReceipts(manifest, origins);
  const ports = new Set(manifest.ports.map(({ index }) => index));
  for (const { message } of gatewayRows(utf8(bytes, '发布回执'), ports, options)) {
    gateway.add(message);
  }
  return { sha256: manifest.gateway.sha256, ...gateway.finish() };
}
