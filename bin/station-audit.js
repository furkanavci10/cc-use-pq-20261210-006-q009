import { pathToFileURL } from 'node:url';
import { explain, inspectBundle } from '../audit/inspection.js';
import { publishReport, readReport, verifyReport } from '../audit/report-file.js';
import { qualityWindow } from '../audit/quality.js';
import { tracePoint } from '../audit/trace.js';
import { parseVisits, reviewVisits } from '../station/visits.js';
import { MAX_GATEWAY, readLocal } from '../recorder/contract.js';

const HELP = [
  '充电枪可用性离线复盘',
  '  audit <采集包目录> <报告路径>',
  '  summary <采集包目录>',
  '  explain <报告路径> <枪口标识> <刻度>',
  '  trace <报告路径> <采集包目录> <枪口标识> <刻度>',
  '  verify <报告路径> <采集包目录> [预期摘要]',
  '  quality <报告路径> <ac|dc|all> <起点> <终点>',
  '  visits <报告路径> <到场 NDJSON 路径>',
].join('\n');

function ordinal(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('调查时点必须为非负整数刻度');
  }
  return Number(value);
}

const commands = {
  audit: {
    sizes: [2],
    async invoke([root, destination]) {
      return publishReport(destination, await inspectBundle(root));
    },
  },
  summary: {
    sizes: [1],
    async invoke([root]) {
      const full = await inspectBundle(root);
      return {
        station: full.station,
        period: full.period,
        controller: full.coverage,
        gateway: full.gateway,
        connectorSummary: full.connectorSummary,
      };
    },
  },
  explain: {
    sizes: [3],
    async invoke([report, port, tick]) {
      const saved = await readReport(report);
      return explain(saved.report, port, ordinal(tick));
    },
  },
  trace: {
    sizes: [4],
    async invoke([report, root, port, tick]) {
      const saved = await readReport(report);
      return tracePoint(saved.report, root, port, ordinal(tick));
    },
  },
  quality: {
    sizes: [4],
    async invoke([report, connector, start, end]) {
      const saved = await readReport(report);
      return qualityWindow(saved.report, connector, ordinal(start), ordinal(end));
    },
  },
  visits: {
    sizes: [2],
    async invoke([report, visits]) {
      const saved = await readReport(report);
      const input = parseVisits(await readLocal(visits, MAX_GATEWAY));
      return reviewVisits(saved.report, input);
    },
  },
  verify: {
    sizes: [2, 3],
    invoke: ([report, root, expected]) => verifyReport(report, root, expected),
  },
};

export async function main(argv, out = process.stdout, err = process.stderr) {
  const [name, ...args] = argv;
  if (name === '--help' && !args.length) {
    out.write(HELP + '\n');
    return 0;
  }
  const command = Object.hasOwn(commands, name) && commands[name];
  if (!command || !command.sizes.includes(args.length)) {
    err.write(HELP + '\n');
    return 2;
  }
  try {
    out.write(JSON.stringify(await command.invoke(args), null, 2) + '\n');
    return 0;
  } catch (error) {
    err.write(`复盘失败：${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2));
}
