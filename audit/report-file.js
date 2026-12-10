import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { json, readLocal, record, sha256, utf8 } from '../recorder/contract.js';
import { inspectBundle } from './inspection.js';
import { validateReport } from './report-validation.js';

const MAX_REPORT_BYTES = 32 * 1024 * 1024;

export function seal(report) {
  validateReport(report);
  return { report, sha256: sha256(Buffer.from(JSON.stringify(report))) };
}

export async function readReport(filename, expected) {
  const data = await readLocal(resolve(filename), MAX_REPORT_BYTES);
  const envelope = json(utf8(data, '复盘报告'), '复盘报告');
  record(envelope, ['report', 'sha256'], '复盘报告');
  const sealed = seal(envelope.report);
  if (sealed.sha256 !== envelope.sha256) {
    throw new Error('复盘报告内容摘要不符');
  }
  if (expected !== undefined && expected !== sealed.sha256) {
    throw new Error('复盘报告不匹配接收方的已知摘要');
  }
  return sealed;
}

async function writeOnce(file, data) {
  const directory = dirname(file);
  const stage = join(directory, `.pending-${randomUUID()}`);
  const handle = await open(stage, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(stage, file);
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } finally {
    await unlink(stage);
  }
}

export async function publishReport(filename, report) {
  const result = seal(report);
  const data = Buffer.from(JSON.stringify(result) + '\n');
  if (data.length > MAX_REPORT_BYTES) {
    throw new Error('复盘报告超过可交接大小');
  }
  try {
    await writeOnce(resolve(filename), data);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    await readReport(filename, result.sha256);
  }
  return receipt(result);
}

function receipt(envelope) {
  return {
    sha256: envelope.sha256,
    station: envelope.report.station,
    period: envelope.report.period,
    ports: envelope.report.ports.length,
    connectorSummary: envelope.report.connectorSummary,
  };
}

export async function verifyReport(filename, root, expected) {
  const saved = await readReport(filename, expected);
  const prepared = seal(await inspectBundle(root));
  if (saved.sha256 !== prepared.sha256) {
    throw new Error('报告与同一来件重新复盘得到的结果不同');
  }
  return { ...receipt(saved), replayed: true };
}
