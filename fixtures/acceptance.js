import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileController, makeStation } from './station.js';

function cli(...args) {
  const result = spawnSync(process.execPath, ['bin/station-audit.js', ...args], {
    encoding: 'utf8', timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const work = await mkdtemp(join(tmpdir(), 'station-availability-'));
try {
  const executable = compileController(join(work, 'controller'));
  const fault = join(work, 'fault');
  const torn = join(work, 'torn');
  const repaired = join(work, 'repaired');
  await makeStation(executable, fault, 'fault');
  await makeStation(executable, torn, 'torn');
  await makeStation(executable, repaired, 'repaired');
  const filename = join(work, 'report.json');
  const receipt = cli('audit', fault, filename);
  const visible = cli('explain', filename, 'north-dc', '31');
  assert.equal(visible.classification, 'false-free');
  assert.equal(visible.site.fault, 44);
  assert.equal(visible.site.evidence.sequence, 5);
  assert.equal(visible.platform.receipt.id, 'a-free');
  assert.equal(cli('explain', filename, 'north-dc', '40').platform.receipt.id, 'a-offline');
  assert.equal(cli('verify', filename, fault, receipt.sha256).replayed, true);
  const tornFile = join(work, 'torn-report.json');
  cli('audit', torn, tornFile);
  const unavailable = cli('explain', tornFile, 'north-dc', '31');
  assert.equal(unavailable.classification, 'unconfirmed-free');
  assert.equal(unavailable.site.evidence.firstMissing, 5);
  const recovered = cli('summary', repaired);
  assert.equal(recovered.controller.missing, 0);
  assert.equal(recovered.controller.unusableCopies[0].reason, 'torn-slot');
  console.log(JSON.stringify({
    confirmed: visible,
    uncertain: unavailable,
    recovered: { missing: recovered.controller.missing, candidates: recovered.controller.committed },
    verified: receipt.sha256,
  }, null, 2));
} finally {
  await rm(work, { recursive: true, force: true });
}
