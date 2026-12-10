import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ack, offer } from '../fixtures/station.js';
import { GatewayReceipts, captureReceipt } from '../gateway/receipts.js';
import { publicTimelines } from '../gateway/visibility.js';
import { flags } from '../recorder/ring.js';
import { PortTimeline, replayStation } from '../station/service-state.js';

const port = { index: 5, id: 'pump-dc', connector: 'dc', minimumAmps: 40 };
const idleBits = flags.present | flags.enabled | flags.selfTest;
const manifest = {
  policy: { maxSilence: 20, idleConfirm: 8, publicLifetime: 24 },
  ports: [port],
  period: { from: 4, to: 94 },
};
function frame(sequence, tick, fields = {}) {
  return { kind: 'slot', sequence, tick, port: 5, bits: idleBits, availableAmps: 80,
    session: 0, meterWatts: 0, fault: 0, file: 'segment.bin', shaPosition: 40, ...fields };
}
function decisionAt(time, portTimeline) {
  return portTimeline.find(({ from, to }) => from <= time && time < to);
}

test('空闲必须经过连续可观察期并在静默到期时降为未知', () => {
  const station = new PortTimeline(port, manifest.policy, manifest.period);
  assert.equal(station.event(frame(1, 5)).reason, 'idle-not-yet-confirmed');
  assert.equal(station.event(frame(2, 12)).reason, 'idle-not-yet-confirmed');
  const confirmed = station.event(frame(3, 13));
  assert.equal(confirmed.state, 'available');
  assert.equal(confirmed.sinceEvidence.sequence, 1);
  assert.equal(confirmed.evidence.sequence, 3);
  assert.equal(station.event(frame(4, 33)).state, 'unknown');
  assert.equal(station.event(frame(5, 41)).state, 'available');
  const timeline = station.finish();
  assert.equal(decisionAt(32, timeline).state, 'available');
  assert.equal(decisionAt(33, timeline).state, 'unknown');
  assert.equal(decisionAt(41, timeline).sinceEvidence.sequence, 4);
  assert.equal(decisionAt(61, timeline).reason, 'observation-expired');
});

test('有硬件限制、物理会话或未核一致性时以业务事实辨别空闲', () => {
  const station = new PortTimeline(port, manifest.policy, manifest.period);
  const cases = [
    [frame(1, 5, { bits: 0 }), ['blocked', 'port-absent']],
    [frame(2, 6, { bits: idleBits | flags.maintenance }), ['blocked', 'hardware-disabled']],
    [frame(3, 7, { fault: 7 }), ['blocked', 'controller-fault']],
    [frame(4, 8, { availableAmps: 39 }), ['blocked', 'capacity-below-contract']],
    [frame(5, 9, { session: 22 }), ['occupied', 'physical-use']],
    [frame(6, 10, { meterWatts: 100 }), ['occupied', 'physical-use']],
    [frame(7, 11, { bits: idleBits | flags.energized }), ['unknown', 'inconsistent-energy']],
    [frame(8, 12, { bits: flags.present | flags.enabled }), ['unknown', 'self-test-pending']],
  ];
  for (const [event, expected] of cases) {
    const result = station.event(event);
    assert.deepEqual([result.state, result.reason], expected);
    assert.equal(result.evidence.sequence, event.sequence);
  }
  assert.equal(station.event(frame(9, 13)).state, 'unknown');
  assert.equal(station.event(frame(10, 21)).state, 'available');
});

test('丢失一槽使跨枪前史失效，之后须用新证据重获确认', () => {
  const second = { ...port, index: 6, id: 'dock-dc' };
  const inputs = [
    frame(1, 2), frame(2, 3, { port: 6 }),
    frame(3, 10), frame(4, 11, { port: 6 }),
    { kind: 'gap', first: 5, last: 6, from: 11, until: 19 },
    frame(7, 19), frame(8, 27), frame(9, 28, { port: 6 }),
  ];
  const { ports, origins } = replayStation(inputs, { ...manifest, ports: [port, second] });
  const one = ports.get(5);
  const two = ports.get(6);
  assert.equal(decisionAt(10, one).state, 'available');
  assert.equal(decisionAt(11, one).reason, 'controller-gap');
  assert.equal(decisionAt(20, one).reason, 'idle-not-yet-confirmed');
  assert.equal(decisionAt(27, one).state, 'available');
  assert.equal(decisionAt(27, two).reason, 'controller-gap');
  assert.equal(decisionAt(28, two).reason, 'idle-not-yet-confirmed');
  assert.equal(origins.has(5), false);
  assert.equal(origins.get(7).port, 5);
});

test('请求未确认、拒绝、过期与被较新生效版本取代均区分', () => {
  const gateway = new GatewayReceipts(manifest, new Map([
    [6, { port: 5, tick: 5, state: 'available' }],
    [7, { port: 5, tick: 11, state: 'blocked' }],
  ]));
  const normal = offer('first', 5, 1, 6, 'free', 6);
  gateway.add(normal);
  gateway.add(ack('first', 8));
  gateway.add(offer('rejected', 5, 2, 9, 'offline', 7));
  gateway.add(ack('rejected', 10, 'rejected'));
  gateway.add(offer('late', 5, 3, 11, 'free', 6));
  const current = offer('current', 5, 4, 12, 'offline', 7);
  gateway.add(current);
  gateway.add(ack('current', 14));
  gateway.add(ack('late', 16));
  gateway.add(offer('expired', 5, 5, 20, 'free', 6));
  gateway.add(normal);
  gateway.add(ack('first', 8));
  gateway.add(ack('expired', 44));
  gateway.add(offer('pending', 5, 6, 55, 'free', 12));
  const output = gateway.finish();
  assert.deepEqual(output.diagnostics, { requests: 6, received: 5, retries: 2, rejected: 1,
    ignored: 2, pending: 1 });
  assert.deepEqual(output.publications.map(({ id, applied, expires, sourceAssessment }) =>
    [id, applied, expires, sourceAssessment]),
  [['first', 8, 30, 'supported'], ['current', 14, 36, 'supported']]);
  const segments = publicTimelines(output.publications, [port], manifest.period).get(5);
  assert.equal(decisionAt(7, segments).status, 'unknown');
  assert.equal(decisionAt(13, segments).publication.id, 'first');
  assert.equal(decisionAt(14, segments).publication.id, 'current');
  assert.equal(decisionAt(36, segments).status, 'unknown');
  assert.equal(decisionAt(78, segments).status, 'unknown');
});

test('回执即使实际已外显也要独立核对引用来源', () => {
  const sources = new Map([
    [1, { port: 6, tick: 4, state: 'available' }],
    [2, { port: 5, tick: 30, state: 'available' }],
    [3, { port: 5, tick: 1, state: 'available' }],
    [4, { port: 5, tick: 25, state: 'unknown' }],
    [5, { port: 5, tick: 27, state: 'occupied' }],
  ]);
  const gateway = new GatewayReceipts(manifest, sources);
  const fixtures = [
    [45, 5, 'source-unavailable'],
    [1, 6, 'source-port-mismatch'],
    [2, 7, 'source-in-future'],
    [3, 23, 'source-expired'],
    [4, 26, 'source-unproven'],
    [5, 29, 'status-mismatch'],
  ];
  fixtures.forEach(([sequence, tick], index) => {
    gateway.add(offer('one-' + index, 5, index + 1, tick, 'free', sequence));
    gateway.add(ack('one-' + index, tick + 1));
  });
  assert.deepEqual(gateway.finish().publications.map(({ sourceAssessment }) => sourceAssessment),
    fixtures.map(([, , expected]) => expected));
});

test('异常时序、版本和重复内容不能被静默接收', () => {
  const gateway = new GatewayReceipts(manifest, new Map());
  gateway.add(offer('base', 5, 2, 7, 'free', 3));
  assert.throws(() => gateway.add(offer('base', 5, 2, 7, 'busy', 3)), /字段不同/);
  assert.throws(() => gateway.add(ack('unknown', 8)), /查不到此前的发布请求/);
  assert.throws(() => gateway.add(offer('new', 5, 1, 9, 'free', 3)), /发布版本未递增/);
  assert.throws(() => gateway.add(ack('base', 4)), /时钟倒退/);
  assert.throws(() => gateway.add(ack('base', 95)), /超出复盘截止点/);
});

test('同一回执的原始行号只以首次匹配为准', () => {
  const rows = [
    offer('other', 5, 1, 12, 'busy', 1),
    offer('chosen', 5, 2, 13, 'free', 2),
    ack('chosen', 14),
    ack('chosen', 14),
  ];
  const serialized = rows.map((row) => JSON.stringify(row)).join('\n');
  const capture = captureReceipt(serialized, new Set([5]), 'chosen');
  assert.equal(capture.offer.line, 2);
  assert.equal(capture.ack.line, 3);
  const different = serialized + '\n' + JSON.stringify(ack('chosen', 15));
  assert.throws(() => captureReceipt(different, new Set([5]), 'chosen'), /同名且内容不一致/);
});
