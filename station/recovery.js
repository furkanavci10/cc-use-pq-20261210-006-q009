import { flags } from '../recorder/ring.js';
import { publicTimelines } from '../gateway/visibility.js';
import { statusAtOffer } from '../gateway/receipts.js';

/**
 * 分阶段恢复复盘的纯分析层。
 *
 * 一条恢复过程必须同时回答两件互相独立的事：
 * 1. 现场既有会话（控制器会话号 + 插接/带电/功率等独立凭据）是否有资格继续，
 *    “待核”只约束新接车的全面开放，不能成为撤销既有会话的理由；
 * 2. 等待确认的新接车是否已具备可证明的空闲观察链（首个健康记录之后的缺采
 *    会重置确认，稳定观察满 idleConfirm 后才可开放）。
 *
 * 发布回执是否把某一类信息真正送到使用者面前，与该主张是否有现场证据支持，
 * 是两个维度：applied 回执解决外显生效，sourceAssessment 与阶段核对解决可证明性。
 */

const PLUGGED = flags.plugged;
const ENERGIZED = flags.energized;
const PRESENT = flags.present;
const ENABLED = flags.enabled;

export function evidenceRef(frame) {
  if (!frame) return null;
  if (Object.hasOwn(frame, 'firstMissing')) {
    return { firstMissing: frame.firstMissing, lastMissing: frame.lastMissing };
  }
  return {
    sequence: frame.sequence,
    file: frame.file,
    offset: frame.offset ?? frame.shaPosition,
    tick: frame.tick,
  };
}

function confirmationFromSegment(segment, required) {
  if (!segment || segment.state !== 'available' || segment.reason !== 'confirmed-idle'
      || !segment.sinceEvidence) {
    return null;
  }
  const sinceTick = segment.sinceEvidence.tick;
  return {
    required,
    sinceSequence: segment.sinceEvidence.sequence,
    sinceTick,
    confirmedAt: segment.from,
    confirmingSequence: segment.evidence?.sequence ?? null,
    observedDuration: segment.evidence ? segment.evidence.tick - sinceTick : null,
    evidence: evidenceRef(segment.evidence),
    sinceEvidence: evidenceRef(segment.sinceEvidence),
  };
}

function segmentAt(segments, tick) {
  let left = 0;
  let right = segments.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (segments[middle].to <= tick) left = middle + 1;
    else right = middle;
  }
  const segment = segments[left];
  return segment && segment.from <= tick ? segment : null;
}

function isLiveCredential(frame) {
  return frame.session > 0
    && (frame.bits & PLUGGED)
    && ((frame.bits & ENERGIZED) || frame.meterWatts > 0);
}

function intakeFromSegment(segment) {
  if (!segment) {
    return { eligibility: 'unknown', decision: 'hold-new-intake', reason: 'no-segment' };
  }
  switch (segment.state) {
    case 'available':
      return { eligibility: 'open', decision: 'allow-new-intake', reason: segment.reason };
    case 'occupied':
      return { eligibility: 'occupied', decision: 'keep-existing-session', reason: segment.reason };
    case 'blocked':
      return { eligibility: 'blocked', decision: 'maintenance-hold', reason: segment.reason };
    case 'unknown':
      if (segment.reason === 'controller-gap') {
        return { eligibility: 'blocked-gap', decision: 'hold-new-intake', reason: segment.reason };
      }
      if (segment.reason === 'idle-not-yet-confirmed') {
        return { eligibility: 'confirming', decision: 'hold-new-intake', reason: segment.reason };
      }
      if (segment.reason === 'observation-expired') {
        return { eligibility: 'stale', decision: 'hold-new-intake', reason: segment.reason };
      }
      return { eligibility: 'unknown', decision: 'hold-new-intake', reason: segment.reason };
    default:
      return { eligibility: 'unknown', decision: 'hold-new-intake', reason: segment.reason ?? 'unknown' };
  }
}

function buildSessions(portFrames, episode, maxSilence, evalTick, losses = [], gapEvents = []) {
  const groups = new Map();
  for (const frame of portFrames) {
    if (!frame.session) continue;
    if (!groups.has(frame.session)) groups.set(frame.session, []);
    groups.get(frame.session).push(frame);
  }
  const sessions = [];
  for (const [sessionId, rawFrames] of groups) {
    const frames = [...rawFrames].sort((a, b) => a.sequence - b.sequence);
    const sequences = frames.map((frame) => frame.sequence);
    const sequenceSet = new Set(sequences);
    const strong = frames.filter(isLiveCredential);
    const meterReadings = frames
      .filter((frame) => frame.meterWatts > 0)
      .map((frame) => ({ sequence: frame.sequence, tick: frame.tick, watts: frame.meterWatts }));
    const independent = frames.length >= 2 && strong.length >= 1;
    const crossesLoss = losses.some((loss) => sequenceSet.has(loss.sequence))
      || gapEvents.some((gap) => sequences.some((seq) => seq < gap.first)
        && sequences.some((seq) => seq > gap.last));

    const verdictAt = (tick) => {
      const up = frames.filter((frame) => frame.tick <= tick);
      if (!up.length) {
        return { verdict: 'unknown', reasons: ['该刻度前没有会话帧'], at: tick };
      }
      const strongUp = up.filter(isLiveCredential);
      const latestStrong = strongUp.at(-1) ?? null;
      const reasons = [];
      if (up.length >= 2) reasons.push('同一控制器会话号有多个已提交帧');
      if (strongUp.length >= 1) reasons.push('存在插接且带电或有功率读数的独立凭据');
      if (episode?.spansFault && up.some((frame) => frame.tick <= episode.lastFault.tick)
          && up.some((frame) => frame.tick >= episode.lastFault.tick)) {
        reasons.push('会话凭据跨越故障时刻');
      }
      if (crossesLoss) reasons.push('同一会话号在采集缺失段两侧（或半写槽补读）均可核对');
      const sessionLastTick = frames.at(-1).tick;
      const endSegment = (episode?.siteSegments ?? []).find((segment) => segment.state === 'available'
        && segment.reason === 'confirmed-idle'
        && segment.from >= sessionLastTick && segment.from <= tick);
      if (endSegment) {
        return {
          verdict: 'ended', at: tick, reasons: [...reasons, '其后已取得确认空闲，会话正常结束'],
          endedAt: endSegment.from,
        };
      }
      if (independent && latestStrong && tick - latestStrong.tick <= maxSilence) {
        return {
          verdict: 'continue', at: tick, reasons,
          latestStrongEvidence: evidenceRef(latestStrong),
          credentialAge: tick - latestStrong.tick,
          withinSilence: true,
        };
      }
      if (independent) {
        return {
          verdict: 'undetermined', at: tick,
          reasons: [...reasons, `最近带电凭据已超过 maxSilence=${maxSilence}，需补采后再确认`],
          latestStrongEvidence: latestStrong ? evidenceRef(latestStrong) : null,
          credentialAge: latestStrong ? tick - latestStrong.tick : null,
          withinSilence: false,
        };
      }
      return {
        verdict: 'not-established', at: tick,
        reasons: ['会话缺少多帧或带电/功率独立凭据，不能据此要求继续'],
        latestStrongEvidence: latestStrong ? evidenceRef(latestStrong) : null,
      };
    };

    const recoveryAnchor = episode?.firstHealthy?.tick ?? frames.at(-1).tick;
    const recovery = verdictAt(recoveryAnchor);
    const cutoff = verdictAt(evalTick);
    sessions.push({
      session: sessionId,
      frames: frames.length,
      sequences,
      firstTick: frames.at(0).tick,
      lastTick: frames.at(-1).tick,
      credential: {
        independent,
        strength: independent ? 'independent' : frames.length === 1 ? 'single-frame' : 'weak',
        liveFrames: strong.length,
        meterReadings,
        maxWatts: Math.max(0, ...meterReadings.map((row) => row.watts)),
        spansFault: Boolean(episode?.spansFault),
        crossesCollectionLoss: crossesLoss,
      },
      recoveryVerdict: recovery,
      cutoffVerdict: cutoff,
      // 值班规则：恢复扰动时刻持有独立凭据的会话必须保持继续资格。
      protectedFromRevocation: recovery.verdict === 'continue' || cutoff.verdict === 'continue',
    });
  }
  return sessions.sort((a, b) => a.session - b.session);
}

function buildInformation(port, rows, gateway, origins, policy, period, evalTick, sessionSequences) {
  const offers = new Map();
  const acks = new Map();
  for (const row of rows) {
    const message = row.message;
    if (message.kind === 'offer') {
      if (message.port === port.index && !offers.has(message.id)) {
        offers.set(message.id, { message, line: row.line });
      }
    } else if (!acks.has(message.id)) {
      acks.set(message.id, { message, line: row.line });
    }
  }
  const publications = gateway.publications.filter((publication) => publication.port === port.index);
  const publicationById = new Map(publications.map((publication) => [publication.id, publication]));
  const timeline = publicTimelines(publications, [{ index: port.index }], period).get(port.index) ?? [];

  return [...offers.values()]
    .map(({ message: offer, line: offerLine }) => {
      const ack = acks.get(offer.id) ?? null;
      const publication = publicationById.get(offer.id) ?? null;
      const sourceAssessment = statusAtOffer(offer, origins, policy.maxSilence);
      const isSessionClaim = offer.status === 'busy' && sessionSequences.has(offer.sourceSequence);
      const classOfInformation = isSessionClaim
        ? 'session-continuation'
        : offer.status === 'free'
          ? 'new-intake-opening'
          : offer.status === 'offline'
            ? 'fault-control'
            : 'other';
      const here = segmentAt(timeline, evalTick);
      const effectiveAtCutoff = here?.publication?.id === offer.id;
      const effectiveWindows = timeline
        .filter((segment) => segment.publication?.id === offer.id)
        .map((segment) => ({ from: segment.from, to: segment.to, status: segment.status }));
      let delivery = 'pending';
      if (ack) {
        if (ack.message.outcome === 'rejected') delivery = 'rejected';
        else if (publication) delivery = 'applied';
        else delivery = 'applied-but-ignored';
      }
      let phaseAssessment = 'not-a-free-claim';
      if (offer.status === 'free') {
        phaseAssessment = sourceAssessment === 'supported'
          ? 'supported-by-confirmed-observation'
          : `unprovable:${sourceAssessment}`;
      }
      return {
        class: classOfInformation,
        claim: offer.status,
        id: offer.id,
        offerLine,
        ackLine: ack?.line ?? null,
        delivery,
        outcome: ack?.message.outcome ?? null,
        issued: offer.tick,
        ackTick: ack?.message.tick ?? null,
        version: offer.version,
        sourceSequence: offer.sourceSequence,
        sourceAssessment,
        claimSupported: sourceAssessment === 'supported',
        phaseAssessment,
        effectiveAtCutoff,
        effectiveWindows,
        receipt: publication ? {
          id: publication.id,
          version: publication.version,
          applied: publication.applied,
          issued: publication.issued,
          expires: publication.expires,
          sourceSequence: publication.sourceSequence,
          sourceAssessment: publication.sourceAssessment,
        } : null,
      };
    })
    .sort((left, right) => left.issued - right.issued || left.offerLine - right.offerLine);
}

function buildDutyNotes(portId, intake, sessions, information, confirmation) {
  const notes = [];
  for (const session of sessions) {
    if (session.protectedFromRevocation
        && (session.recoveryVerdict.verdict === 'continue'
          || session.cutoffVerdict.verdict === 'continue')) {
      const at = session.cutoffVerdict.verdict === 'continue'
        ? session.cutoffVerdict.at
        : session.recoveryVerdict.at;
      notes.push(`${portId}：既有会话 ${session.session} 持有 ${session.frames} 帧同一会话号与带电/功率独立凭据`
        + `（恢复锚点判定 ${session.recoveryVerdict.verdict}，刻度 ${at}），继续资格成立；`
        + '“待核”只针对新接车，不得中止或撤销该会话。');
    } else if (session.cutoffVerdict.verdict === 'ended') {
      notes.push(`${portId}：会话 ${session.session} 已在确认空闲后正常结束（${session.cutoffVerdict.endedAt}）。`);
    }
  }
  if (intake.decision === 'hold-new-intake') {
    if (intake.eligibility === 'blocked-gap') {
      notes.push(`${portId}：恢复开头的首个健康记录之后存在采集缺失，空闲确认被重置，新接车资格为 blocked-gap；`
        + '在可信补读与连续稳定观察满足 idleConfirm 前，不得向新车承诺 free。');
    } else if (intake.eligibility === 'confirming') {
      notes.push(`${portId}：首个健康记录后的空闲观察时长尚未达到 idleConfirm=${confirmation?.required ?? '?'}，`
        + '新接车维持 confirming，不得提前全面开放。');
    } else if (intake.eligibility === 'stale') {
      notes.push(`${portId}：空闲证据已超过 maxSilence，需补采后重新确认，新接车继续待核。`);
    } else {
      notes.push(`${portId}：现场状态尚不能证明新接车可用（${intake.reason}），维持待核。`);
    }
  } else if (intake.decision === 'allow-new-intake') {
    const opening = information.find((item) => item.class === 'new-intake-opening'
      && item.delivery === 'applied' && item.claimSupported);
    notes.push(`${portId}：连续空闲已满足确认时长（自序号 ${confirmation?.sinceSequence ?? '?'}，`
      + `确认于刻度 ${confirmation?.confirmedAt ?? intake.at}），新接车资格 open；`
      + (opening ? `开放回执 ${opening.id}（第 ${opening.offerLine}/${opening.ackLine} 行）已采纳，`
        + `生效窗口 ${opening.effectiveWindows.map((w) => `[${w.from},${w.to})`).join('、')}。`
        : '但尚未见到有据的采纳开放回执，发布侧仍需补发布。'));
  } else if (intake.decision === 'keep-existing-session') {
    notes.push(`${portId}：枪口由既有会话占用，新接车继续等待，平台应保持 busy。`);
  } else if (intake.decision === 'maintenance-hold') {
    notes.push(`${portId}：硬件/故障限制仍在（${intake.reason}），不得开放新接车。`);
  }
  for (const item of information) {
    if (item.class === 'new-intake-opening' && item.delivery === 'rejected') {
      notes.push(`${portId}：提前开放请求 ${item.id}（第 ${item.offerLine} 行）的回执为 rejected`
        + `（第 ${item.ackLine} 行），未改变车主可见状态。`);
    }
    if (item.class === 'new-intake-opening' && item.delivery === 'applied' && !item.claimSupported) {
      notes.push(`${portId}：开放回执 ${item.id} 虽已 applied 并可能外显，但其依据帧评估为 ${item.sourceAssessment}，`
        + '属于缺失证据的开放承诺，值班应核对并要求刷新/撤回。');
    }
    if (item.class === 'session-continuation' && item.delivery === 'applied'
        && !item.effectiveAtCutoff && item.effectiveWindows.length) {
      notes.push(`${portId}：会话继续信息 ${item.id} 曾在 ${item.effectiveWindows
        .map((w) => `[${w.from},${w.to})`).join('、')} 对使用者生效；当前刻度已被更新版本或有效期越过，需确认展示一致。`);
    }
  }
  return notes;
}

export function analyzeRecoveryView(input) {
  const { report = null, manifest, recorder, replay, gateway, rows = [], asOf = null } = input;
  const period = manifest.period;
  const policy = manifest.policy;
  const cutoff = asOf ?? period.to;
  const evalTick = Math.min(cutoff, period.to - 1);
  const events = recorder.events;
  const copies = recorder.coverage?.unusableCopies ?? [];
  const gapEvents = events.filter((event) => event.kind === 'gap');

  const ports = [...manifest.ports]
    .sort((a, b) => a.index - b.index)
    .map((port) => {
      const siteSegments = replay.ports.get(port.index) ?? [];
      const portFrames = events
        .filter((event) => event.kind === 'slot' && event.port === port.index)
        .sort((a, b) => a.sequence - b.sequence);
      const faultFrames = portFrames.filter((frame) => frame.fault > 0);
      const lastFault = faultFrames.at(-1) ?? null;
      const afterFault = lastFault
        ? portFrames.filter((frame) => frame.sequence > lastFault.sequence)
        : [];
      const firstHealthy = lastFault
        ? (afterFault.find((frame) => frame.fault === 0
          && (frame.bits & PRESENT) && (frame.bits & ENABLED)) ?? null)
        : null;

      const episode = lastFault && firstHealthy ? {
        portIndex: port.index,
        lastFault,
        firstHealthy,
        spansFault: true,
        crossesLoss: false,
        siteSegments,
        periodTo: period.to,
      } : null;

      // 缺采/半写槽与本枪恢复段的关联：可信补读按记录端口归属；
      // 无副本的缺采按缺口序号区间与本枪控制器缺口段关联。
      const losses = copies
        .map((copy) => {
          const repaired = recorder.records?.get(copy.sequence) ?? null;
          const inGap = gapEvents.some((gap) => gap.first <= copy.sequence && copy.sequence <= gap.last);
          if (repaired && repaired.port !== port.index) return null;
          if (!repaired && !inGap) return null;
          return {
            sequence: copy.sequence,
            position: copy.position,
            reason: copy.reason,
            file: copy.file,
            repairedBy: repaired ? evidenceRef(repaired) : null,
          };
        })
        .filter(Boolean);
      const episodeGaps = gapEvents
        .filter((gap) => !lastFault || gap.last >= lastFault.sequence)
        .map((gap) => ({
          first: gap.first, last: gap.last, from: gap.from, until: gap.until, previous: gap.previous,
        }));

      const sessions = buildSessions(portFrames, episode, policy.maxSilence, evalTick, losses, gapEvents);

      const currentSegment = segmentAt(siteSegments, evalTick);
      const intakeBase = intakeFromSegment(currentSegment);
      const afterHealthySegments = firstHealthy
        ? siteSegments.filter((segment) => segment.from >= firstHealthy.tick
          && segment.state === 'available' && segment.reason === 'confirmed-idle')
        : [];
      const openSegment = afterHealthySegments[0]
        ?? (!firstHealthy && currentSegment?.state === 'available' ? currentSegment : null);
      let confirmation = confirmationFromSegment(openSegment, policy.idleConfirm);
      if (!confirmation && currentSegment?.state === 'available') {
        confirmation = confirmationFromSegment(currentSegment, policy.idleConfirm);
      }
      const intake = {
        at: evalTick,
        ...intakeBase,
        site: currentSegment ? {
          state: currentSegment.state,
          reason: currentSegment.reason,
          evidence: evidenceRef(currentSegment.evidence),
        } : null,
        confirmation,
      };

      const sessionSequences = new Set(portFrames.filter((frame) => frame.session > 0).map((frame) => frame.sequence));
      const information = buildInformation(
        port, rows, gateway, replay.origins, policy, period, evalTick, sessionSequences);

      const postHealthyLoss = losses.some((loss) => !firstHealthy || loss.sequence >= firstHealthy.sequence);
      const gapBlocks = Boolean(episode && (postHealthyLoss
        || episodeGaps.some((gap) => (firstHealthy ? gap.last >= firstHealthy.sequence : true))
        || intake.eligibility === 'blocked-gap'));
      const protectedSession = sessions.find((session) => session.protectedFromRevocation
        && (session.recoveryVerdict.verdict === 'continue'
          || session.cutoffVerdict.verdict === 'continue')) ?? null;
      const openingReceipt = information.find((item) => item.class === 'new-intake-opening'
        && item.delivery === 'applied' && item.claimSupported && item.effectiveAtCutoff) ?? null;

      const assertions = {
        missingSegmentBlocksOpening: {
          confirmed: gapBlocks,
          rule: '首个健康记录之后、空闲确认完成之前存在缺采或半写槽时，全面开放被阻止',
          firstHealthy: firstHealthy ? evidenceRef(firstHealthy) : null,
          losses,
          gaps: episodeGaps,
          intakeAtCutoff: intake.eligibility,
        },
        existingSessionProtected: {
          confirmed: Boolean(protectedSession),
          rule: '持有同一会话号多帧与带电/功率独立凭据的既有会话，在待核或缺采期间保持继续资格，不得错误撤销',
          session: protectedSession?.session ?? null,
          credential: protectedSession?.credential ?? null,
          recoveryVerdict: protectedSession?.recoveryVerdict ?? null,
          cutoffVerdict: protectedSession?.cutoffVerdict ?? null,
        },
        stableObservationOpens: {
          confirmed: Boolean(openSegment),
          rule: '缺段之后取得满足 idleConfirm 的连续稳定空闲观察，且开放主张有采纳回执时，可以对新接车开放',
          openedAt: openSegment?.from ?? null,
          confirmation,
          openingReceipt: openingReceipt
            ? { id: openingReceipt.id, offerLine: openingReceipt.offerLine, ackLine: openingReceipt.ackLine,
              applied: openingReceipt.receipt?.applied ?? null, effectiveWindows: openingReceipt.effectiveWindows }
            : null,
          pending: !openSegment,
        },
      };

      const dutyNotes = buildDutyNotes(port.id, intake, sessions, information, confirmation);
      const reportPoint = report
        ? reportPortPoint(report, port.id, evalTick)
        : null;

      return {
        index: port.index,
        id: port.id,
        connector: port.connector,
        minimumAmps: port.minimumAmps,
        episode: episode ? {
          fault: {
            code: lastFault.fault,
            ...evidenceRef(lastFault),
          },
          firstHealthy: firstHealthy ? evidenceRef(firstHealthy) : null,
          losses,
          gaps: episodeGaps,
          recoveredOpenAt: openSegment?.from ?? null,
        } : null,
        sessions,
        intake,
        information,
        assertions,
        dutyNotes,
        reportPoint,
      };
    });

  const aggregateCheck = (key) => ({
    confirmed: ports.some((port) => port.assertions[key].confirmed),
    rule: ports.find((port) => port.assertions[key].confirmed)?.assertions[key].rule
      ?? ports[0]?.assertions[key].rule ?? '',
    ports: ports
      .filter((port) => port.assertions[key].confirmed || port.episode)
      .map((port) => ({ port: port.id, ...port.assertions[key] })),
  });

  const checks = {
    missingSegmentBlocksOpening: aggregateCheck('missingSegmentBlocksOpening'),
    existingSessionProtected: aggregateCheck('existingSessionProtected'),
    stableObservationOpens: aggregateCheck('stableObservationOpens'),
  };

  const summary = {
    ports: ports.length,
    recoveryEpisodes: ports.filter((port) => port.episode).length,
    independentSessionsContinue: ports.reduce((count, port) => count
      + port.sessions.filter((session) => session.credential.independent
        && session.cutoffVerdict.verdict === 'continue').length, 0),
    sessionsEnded: ports.reduce((count, port) => count
      + port.sessions.filter((session) => session.cutoffVerdict.verdict === 'ended').length, 0),
    intakeOpen: ports.filter((port) => port.intake.eligibility === 'open').length,
    intakeBlockedGap: ports.filter((port) => port.intake.eligibility === 'blocked-gap').length,
    informationEffectiveAtCutoff: ports.reduce((count, port) => count
      + port.information.filter((item) => item.effectiveAtCutoff).length, 0),
    unprovenAppliedPromises: ports.reduce((count, port) => count
      + port.information.filter((item) => item.delivery === 'applied' && !item.claimSupported).length, 0),
  };

  return {
    asOf: cutoff,
    evalTick,
    period,
    policy,
    ports,
    checks,
    summary,
  };
}

function reportPortPoint(report, portId, tick) {
  const port = report.ports.find((candidate) => candidate.id === portId);
  if (!port) return null;
  const segment = segmentAt(port.timeline, tick);
  if (!segment) return null;
  return {
    tick,
    classification: segment.classification,
    effect: segment.effect,
    siteState: segment.site?.state ?? null,
    siteReason: segment.site?.reason ?? null,
    platformStatus: segment.platform?.status ?? null,
    receipt: segment.platform?.receipt?.id ?? null,
  };
}
