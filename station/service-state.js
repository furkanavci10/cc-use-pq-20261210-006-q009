import { flags } from '../recorder/ring.js';

function frameDecision(event, port) {
  const has = (mask) => Boolean(event.bits & mask);
  const evidence = {
    sequence: event.sequence,
    file: event.file,
    offset: event.shaPosition,
    tick: event.tick,
  };
  if (!has(flags.present)) {
    return { state: 'blocked', reason: 'port-absent', evidence };
  }
  if (event.fault) {
    return { state: 'blocked', reason: 'controller-fault', evidence, fault: event.fault };
  }
  if (has(flags.maintenance) || !has(flags.enabled)) {
    return { state: 'blocked', reason: 'hardware-disabled', evidence };
  }
  if (has(flags.energized) && (!event.session || !has(flags.plugged))) {
    return { state: 'unknown', reason: 'inconsistent-energy', evidence };
  }
  if (has(flags.plugged) || event.session || event.meterWatts > 0) {
    return { state: 'occupied', reason: 'physical-use', evidence };
  }
  if (!has(flags.selfTest)) {
    return { state: 'unknown', reason: 'self-test-pending', evidence };
  }
  if (event.availableAmps < port.minimumAmps) {
    return { state: 'blocked', reason: 'capacity-below-contract', evidence };
  }
  return { state: 'candidate', reason: 'idle-candidate', evidence };
}

export class PortTimeline {
  constructor(port, policy, period) {
    this.port = port;
    this.policy = policy;
    this.period = period;
    this.current = { state: 'unknown', reason: 'before-first-observation', evidence: null };
    this.since = 0;
    this.until = null;
    this.candidateSince = null;
    this.candidateFrom = null;
    this.segments = [];
  }

  #emit(to) {
    const from = Math.max(this.since, this.period.from);
    const until = Math.min(to, this.period.to);
    if (from < until) {
      this.segments.push({ from, to: until, ...this.current });
    }
  }

  #replace(tick, next, expires = null) {
    this.#emit(tick);
    this.current = next;
    this.since = tick;
    this.until = expires;
  }

  #resetCandidate() {
    this.candidateSince = null;
    this.candidateFrom = null;
  }

  #flush(tick) {
    if (this.until !== null && this.until <= tick) {
      const expires = this.until;
      const evidence = this.current.evidence;
      this.#replace(expires, { state: 'unknown', reason: 'observation-expired', evidence });
      this.#resetCandidate();
    }
  }

  event(event) {
    this.#flush(event.tick);
    const result = frameDecision(event, this.port);
    if (result.state === 'candidate') {
      if (this.candidateSince === null) {
        this.candidateSince = event.tick;
        this.candidateFrom = result.evidence;
      }
      if (event.tick - this.candidateSince >= this.policy.idleConfirm) {
        result.state = 'available';
        result.reason = 'confirmed-idle';
        result.sinceEvidence = this.candidateFrom;
      } else {
        result.state = 'unknown';
        result.reason = 'idle-not-yet-confirmed';
      }
    } else {
      this.#resetCandidate();
    }
    this.#replace(event.tick, result, event.tick + this.policy.maxSilence);
    return result;
  }

  gap(gap) {
    this.#flush(gap.from);
    this.#replace(gap.from, {
      state: 'unknown',
      reason: 'controller-gap',
      evidence: { firstMissing: gap.first, lastMissing: gap.last },
    });
    this.#resetCandidate();
  }

  finish() {
    this.#flush(this.period.to);
    this.#emit(this.period.to);
    return this.segments;
  }
}

export function replayStation(events, manifest) {
  const ports = new Map(manifest.ports.map((port) =>
    [port.index, new PortTimeline(port, manifest.policy, manifest.period)]));
  const origins = new Map();
  const { to } = manifest.period;
  for (const event of events) {
    if (event.kind === 'gap') {
      if (event.from >= to) break;
      for (const port of ports.values()) {
        port.gap(event);
      }
    } else {
      if (event.tick >= to) break;
      const decision = ports.get(event.port).event(event);
      origins.set(event.sequence, {
        port: event.port,
        tick: event.tick,
        state: decision.state,
        reason: decision.reason,
      });
    }
  }
  return {
    ports: new Map([...ports].map(([index, port]) => [index, port.finish()])),
    origins,
  };
}
