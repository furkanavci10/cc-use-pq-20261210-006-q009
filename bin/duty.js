#!/usr/bin/env node
// 日常值班入口：等价于 `node bin/station-audit.js recovery <报告> <采集包> [交接刻度]`。
// 值班员可直接 `node bin/duty.js <报告路径> <采集包目录> [交接刻度]`，
// 或使用 `npm run duty -- <报告路径> <采集包目录> [交接刻度]`。
import { pathToFileURL } from 'node:url';
import { main } from './station-audit.js';

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const argv = args[0] === '--help' || args[0] === '-h' ? ['--help'] : ['recovery', ...args];
  process.exitCode = await main(argv);
}
