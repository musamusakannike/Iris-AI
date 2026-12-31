/**
 * Measures how fast and how accurate Walk Guard is on a folder of photos.
 *
 *   npx tsx scripts/measure-walk-guard.ts <folder> [model ...]
 *
 * Name photos danger-*.jpg or safe-*.jpg by what they really show. Makes paid API calls.
 * Set GOAL="the exit" to test steering towards something.
 */
import fs from 'fs';
import path from 'path';
import { env } from '../src/config/env';
import { checkFrame } from '../src/services/walkGuard.service';

const [folder, ...chosen] = process.argv.slice(2);
if (!folder) throw new Error('Usage: measure-walk-guard.ts <folder> [model ...]');
const models = chosen.length ? chosen : [env.OPENROUTER_GUARD_MODEL];
const photos = fs.readdirSync(folder).filter((f) => /^(danger|safe)-.*\.jpe?g$/i.test(f));

const measure = async (model: string): Promise<string> => {
  const lines: string[] = [];
  const times: number[] = [];
  const answeredBy = new Set<string>();
  let cost = 0;
  let missed = 0;
  let falseAlarms = 0;
  let failed = 0;
  const queue = [...photos];

  const worker = async (): Promise<void> => {
    for (let photo = queue.shift(); photo; photo = queue.shift()) {
      const image = fs.readFileSync(path.join(folder, photo)).toString('base64');
      try {
        const check = await checkFrame(
          image,
          { mode: 'explore', recent: [], goal: process.env.GOAL },
          undefined,
          model
        );
        const { level, kind, say, distance, advice } = check.result;
        times.push(check.readingMs);
        answeredBy.add(check.model);
        cost += check.cost ?? 0;
        const wrong = photo.startsWith('danger') !== (level === 'danger');
        if (wrong && photo.startsWith('danger')) missed += 1;
        else if (wrong) falseAlarms += 1;
        lines.push(`  ${wrong ? 'X' : ' '} ${photo}: ${level}/${kind}/${distance} "${say}" > "${advice}" ${check.readingMs}ms ${check.model}`);
      } catch (err: any) {
        failed += 1;
        lines.push(`  ! ${photo}: ${err?.message?.slice(0, 160)}`);
      }
    }
  };
  // Two at a time, like Live mode
  await Promise.all([worker(), worker()]);

  times.sort((a, b) => a - b);
  const checksPerMinute = 60000 / env.LIVE_MIN_INTERVAL_MS;
  return [
    `\n${model} (answered by ${[...answeredBy].join(', ')})`,
    ...lines.sort(),
    `  median ${times[Math.floor(times.length / 2)]}ms, slowest ${times[times.length - 1]}ms | ` +
      `missed ${missed}, false alarms ${falseAlarms}, failed ${failed} of ${photos.length} | ` +
      `about $${((cost / Math.max(times.length, 1)) * checksPerMinute).toFixed(4)}/min`,
  ].join('\n');
};

Promise.all(models.map(measure)).then((reports) => console.log(reports.join('\n')));
