import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

for (const directory of ['audit', 'bin', 'fixtures', 'gateway', 'recorder', 'station', 'tests', 'tools']) {
  for (const name of await readdir(directory)) {
    if (!name.endsWith('.js')) continue;
    const result = spawnSync(process.execPath, ['--check', join(directory, name)], { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw result.error ?? new Error(`JavaScript 检查失败：${name}`);
    }
  }
}
const native = spawnSync('/usr/bin/gcc-12', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-fsyntax-only',
  'fixtures/controller.c'], { stdio: 'inherit' });
if (native.error || native.status) {
  throw native.error ?? new Error('原生样本布局或构建有误');
}
console.log('JavaScript 与本地模拟器构建检查通过');
