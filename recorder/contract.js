import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const DECODER = new TextDecoder('utf-8', { fatal: true });
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const FILE = /^[a-z0-9][a-z0-9_.-]{0,79}$/;
const HASH = /^[a-f0-9]{64}$/;

export const MAX_TICK = 0xffffffff;
export const MAX_PORTS = 32;
export const MAX_FILE = 2 * 1024 * 1024;
export const MAX_GATEWAY = 1024 * 1024;

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function record(value, keys, context) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context}必须是对象`);
  }
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${context}字段不符合协议`);
  }
}

export function uint(value, min, max, context) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${context}超出整数范围`);
  }
  return value;
}

export function id(value, context) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(`${context}标识无效`);
  }
  return value;
}

export function json(text, context) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${context}不是有效 JSON`, { cause: error });
  }
}

export function utf8(bytes, context) {
  try {
    return DECODER.decode(bytes);
  } catch (error) {
    throw new Error(`${context}不是 UTF-8`, { cause: error });
  }
}

function safeFilename(name) {
  if (typeof name !== 'string' || !FILE.test(name) || name.endsWith('.')
      || /^(con|aux|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/.test(name)) {
    throw new Error('文件名必须是包内普通小写文件名');
  }
  return name;
}

export async function readLocal(path, maxBytes) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxBytes) {
    throw new Error('来件不是限额内的普通文件');
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== info.size || stat.size > maxBytes) {
      throw new Error('来件在读取前已变化');
    }
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) {
        throw new Error('来件在读取时被截断');
      }
      offset += bytesRead;
    }
    const tail = await handle.read(Buffer.alloc(1), 0, 1);
    if (tail.bytesRead) {
      throw new Error('来件在读取时增长');
    }
    return data;
  } finally {
    await handle.close();
  }
}

function descriptor(object, context, files) {
  record(object, ['file', 'sha256'], context);
  const name = safeFilename(object.file);
  if (files.has(name) || typeof object.sha256 !== 'string' || !HASH.test(object.sha256)) {
    throw new Error(`${context}来件重名或摘要无效`);
  }
  files.add(name);
}

export function parseManifest(value) {
  record(value, ['schema', 'station', 'boot', 'period', 'ports', 'snapshots', 'gateway', 'policy'], '场站采集声明');
  if (value.schema !== 1) {
    throw new Error('不支持的场站采集声明版本');
  }
  id(value.station, '场站');
  uint(value.boot, 1, MAX_TICK, '控制器启动代际');
  record(value.period, ['from', 'to'], '复盘时段');
  uint(value.period.from, 0, MAX_TICK - 1, '复盘起点');
  uint(value.period.to, value.period.from + 1, MAX_TICK, '复盘终点');
  if (!Array.isArray(value.ports) || !value.ports.length || value.ports.length > MAX_PORTS) {
    throw new Error('枪口数量超限');
  }
  const indices = new Set();
  const ids = new Set();
  for (const port of value.ports) {
    record(port, ['index', 'id', 'connector', 'minimumAmps'], '枪口声明');
    uint(port.index, 1, MAX_PORTS, '枪口硬件编号');
    id(port.id, '枪口');
    uint(port.minimumAmps, 1, 1000, '最低服务电流');
    if (!['dc', 'ac'].includes(port.connector) || indices.has(port.index) || ids.has(port.id)) {
      throw new Error('枪口编号重复或接口类型未知');
    }
    ids.add(port.id);
    indices.add(port.index);
  }
  if (!Array.isArray(value.snapshots) || !value.snapshots.length || value.snapshots.length > 32) {
    throw new Error('环快照数量超限');
  }
  const files = new Set(['manifest.json']);
  for (const snapshot of value.snapshots) {
    descriptor(snapshot, '环快照', files);
  }
  descriptor(value.gateway, '发布回执', files);
  record(value.policy, ['maxSilence', 'idleConfirm', 'publicLifetime'], '服务策略');
  uint(value.policy.maxSilence, 2, 60000, '最长采样间隔');
  uint(value.policy.idleConfirm, 1, value.policy.maxSilence - 1, '空闲确认时长');
  uint(value.policy.publicLifetime, 1, 3600000, '对外状态有效期');
  return value;
}

export async function loadManifest(root) {
  const directory = await realpath(root);
  const bytes = await readLocal(join(directory, 'manifest.json'), 96 * 1024);
  return {
    root: directory,
    manifest: parseManifest(json(utf8(bytes, '采集声明'), '采集声明')),
    manifestHash: sha256(bytes),
  };
}

export async function readDeclared(directory, declaration, maxBytes) {
  const file = safeFilename(declaration.file);
  const bytes = await readLocal(join(directory, file), maxBytes);
  if (sha256(bytes) !== declaration.sha256) {
    throw new Error(`${file} 的摘要与声明不符`);
  }
  return bytes;
}
