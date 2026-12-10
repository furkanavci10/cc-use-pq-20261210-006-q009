const DISPLAYED = new Map([
  ['available', 'free'],
  ['occupied', 'busy'],
  ['blocked', 'offline'],
]);

export const classifications = Object.freeze([
  'matched',
  'false-free',
  'hidden-free',
  'wrong-restriction',
  'unconfirmed-free',
  'platform-unknown',
  'site-unknown',
  'both-unknown',
]);

export function compare(site, publicStatus) {
  const expected = DISPLAYED.get(site);
  if (!expected && publicStatus === 'unknown') return 'both-unknown';
  if (!expected) return publicStatus === 'free' ? 'unconfirmed-free' : 'site-unknown';
  if (publicStatus === 'unknown') return 'platform-unknown';
  if (publicStatus === expected) return 'matched';
  if (publicStatus === 'free') return 'false-free';
  if (expected === 'free') return 'hidden-free';
  return 'wrong-restriction';
}

export function handsetImpact(label) {
  if (label === 'false-free') return 'misdirected';
  if (label === 'hidden-free') return 'unlisted-capacity';
  if (label === 'unconfirmed-free') return 'unproven-offer';
  return null;
}

export function seek(intervals, tick) {
  let left = 0;
  let right = intervals.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (intervals[middle].to <= tick) left = middle + 1;
    else right = middle;
  }
  const interval = intervals[left];
  return interval && interval.from <= tick ? interval : null;
}

export function reconcile(siteSegments, platformSegments, period) {
  let siteIndex = 0;
  let publicIndex = 0;
  let cursor = period.from;
  const intervals = [];
  while (cursor < period.to) {
    const site = siteSegments[siteIndex];
    const publicState = platformSegments[publicIndex];
    if (!site || !publicState || site.from > cursor || publicState.from > cursor
        || site.to <= cursor || publicState.to <= cursor) {
      throw new Error('物理状态与公开状态未覆盖完整复盘范围');
    }
    const end = Math.min(site.to, publicState.to, period.to);
    const label = compare(site.state, publicState.status);
    const publication = publicState.publication;
    intervals.push({
      from: cursor,
      to: end,
      classification: label,
      effect: handsetImpact(label),
      site: {
        state: site.state,
        reason: site.reason,
        evidence: site.evidence,
        ...(site.sinceEvidence ? { sinceEvidence: site.sinceEvidence } : {}),
        ...(site.fault !== undefined ? { fault: site.fault } : {}),
      },
      platform: {
        status: publicState.status,
        receipt: publication ? {
          id: publication.id,
          version: publication.version,
          applied: publication.applied,
          issued: publication.issued,
          expires: publication.expires,
          sourceSequence: publication.sourceSequence,
          sourceAssessment: publication.sourceAssessment,
        } : null,
      },
    });
    cursor = end;
    if (site.to === end) siteIndex++;
    if (publicState.to === end) publicIndex++;
  }
  return intervals;
}

export function durations(intervals) {
  const totals = Object.fromEntries(classifications.map((classification) => [classification, 0]));
  for (const row of intervals) {
    totals[row.classification] += row.to - row.from;
  }
  return totals;
}

export function connectorTotals(ports) {
  const groups = new Map();
  for (const port of ports) {
    const totals = groups.get(port.connector) ?? {
      connector: port.connector,
      ports: 0,
      durations: durations([]),
    };
    totals.ports++;
    for (const label of classifications) {
      totals.durations[label] += port.durations[label];
    }
    groups.set(port.connector, totals);
  }
  return [...groups.values()].sort((left, right) => left.connector.localeCompare(right.connector, 'en'));
}

export function mismatchEpisodes(intervals) {
  const episodes = [];
  for (const row of intervals) {
    if (!row.effect) {
      continue;
    }
    const previous = episodes.at(-1);
    if (previous?.to === row.from && previous.effect === row.effect
        && previous.receipt === row.platform.receipt?.id) {
      previous.to = row.to;
      previous.reasons = [...new Set([...previous.reasons, row.site.reason])];
      continue;
    }
    episodes.push({
      from: row.from,
      to: row.to,
      effect: row.effect,
      receipt: row.platform.receipt?.id ?? null,
      reasons: [row.site.reason],
    });
  }
  return episodes;
}
