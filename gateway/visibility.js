export function publicTimelines(publications, ports, period) {
  const groups = new Map(ports.map(({ index }) => [index, []]));
  for (const publication of publications) {
    groups.get(publication.port).push(publication);
  }
  const timelines = new Map();
  for (const [index, rows] of groups) {
    const timeline = [];
    let cursor = period.from;
    for (const [rowIndex, row] of rows.entries()) {
      const begin = Math.max(row.applied, period.from);
      const finish = Math.min(rows[rowIndex + 1]?.applied ?? period.to, row.expires, period.to);
      if (finish <= begin) {
        continue;
      }
      if (cursor < begin) {
        timeline.push({ from: cursor, to: begin, status: 'unknown', publication: null });
      }
      timeline.push({
        from: begin,
        to: finish,
        status: row.status,
        publication: row,
      });
      cursor = finish;
    }
    if (cursor < period.to) {
      timeline.push({ from: cursor, to: period.to, status: 'unknown', publication: null });
    }
    timelines.set(index, timeline);
  }
  return timelines;
}
