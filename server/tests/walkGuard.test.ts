import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { GuardContext, GuardReading, WalkGuard, readPartial, withoutDirection } from '../src/services/walkGuard.service';

process.env.OPENROUTER_API_KEY ||= 'test';

const reading = (over: Partial<GuardReading> = {}): GuardReading => ({
  level: 'danger',
  kind: 'stairs_down',
  distance: 'near',
  say: 'Stop. Stairs down.',
  ...over,
});

/** A guard whose checks return the given readings, one per frame, `delay` ms after the frame */
const setup = () => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const said: string[] = [];
  const contexts: GuardContext[] = [];
  let advice = '';
  let checks = 0;
  let next = reading();
  let delay = 0;
  const guard = new WalkGuard(
    {
      onDanger: (r) => said.push(`danger:${r.say}`),
      onNotice: (r) => said.push(`notice:${r.say}`),
      onGuide: (say, isForDanger) => said.push(`${isForDanger ? 'advice' : 'guide'}:${say}`),
      onChecked: () => (checks += 1),
    },
    async (_image, context, onReading) => {
      const mine = next;
      contexts.push(context);
      if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      onReading?.(mine);
      return { result: { ...mine, view: 'ok', advice }, readingMs: 0, model: 'fake' };
    }
  );
  const frame = async (r: GuardReading, wait = 1000) => {
    next = r;
    await guard.handleFrame('x', 'explore');
    mock.timers.tick(wait);
  };
  return {
    guard,
    said,
    contexts,
    setAdvice: (text: string) => (advice = text),
    frame,
    checks: () => checks,
    slow: (ms: number, r = reading()) => {
      delay = ms;
      next = r;
    },
  };
};

test('says a danger once, then reminds less and less often', async () => {
  const { said, frame } = setup();
  for (let second = 0; second < 25; second++) await frame(reading());
  assert.equal(said.length, 3); // at 0 s, 6 s and 18 s
  mock.timers.reset();
});

test('warns again at once when a far danger becomes near', async () => {
  const { said, frame } = setup();
  await frame(reading({ distance: 'far', say: 'Stairs down.' }));
  await frame(reading());
  assert.deepEqual(said, ['danger:Stairs down.', 'danger:Stop. Stairs down.']);
  mock.timers.reset();
});

test('a vehicle cuts in on any other warning', async () => {
  const { said, frame } = setup();
  await frame(reading());
  await frame(reading({ kind: 'vehicle', say: 'Car, right.' }));
  assert.equal(said.length, 2);
  mock.timers.reset();
});

test('lets a warning finish before naming a different danger', async () => {
  const { said, frame } = setup();
  await frame(reading({ kind: 'crossing', say: 'Stop. Tracks ahead.' }));
  await frame(reading({ kind: 'drop', say: 'Stop. Platform edge.' }));
  assert.equal(said.length, 1);
  await frame(reading({ kind: 'drop', say: 'Stop. Platform edge.' }));
  assert.equal(said.length, 2);
  mock.timers.reset();
});

test('notices are spaced out but do not delay danger', async () => {
  const { said, frame } = setup();
  await frame(reading({ level: 'notice', kind: 'door', say: 'Door ahead.' }));
  await frame(reading({ level: 'notice', kind: 'person', say: 'Person ahead.' }));
  await frame(reading());
  assert.deepEqual(said, ['notice:Door ahead.', 'danger:Stop. Stairs down.']);
  mock.timers.reset();
});

test('drops warnings that arrive too late, and everything after stop', async () => {
  const { guard, said, checks, slow } = setup();
  slow(4000);
  const late = guard.handleFrame('x', 'explore');
  mock.timers.tick(4000);
  await late;
  assert.deepEqual([said.length, checks()], [0, 0]);
  slow(1000);
  const stopped = guard.handleFrame('x', 'explore');
  guard.stop();
  mock.timers.tick(1000);
  await stopped;
  assert.equal(said.length, 0);
  mock.timers.reset();
});

test('reads a warning before the reply has finished', () => {
  const start = '{"level":"danger","kind":"curb","distance":"near","say":"Step';
  assert.equal(readPartial(start), undefined);
  assert.equal(readPartial(`${start} up."`)?.say, 'Step up.');
});

test('advice follows a warning once, and later checks know what was said', async () => {
  const { said, contexts, setAdvice, frame } = setup();
  setAdvice('Handrail on your right.');
  await frame(reading());
  await frame(reading());
  assert.deepEqual(said, ['danger:Stop. Stairs down.', 'advice:Handrail on your right.']);
  assert.deepEqual(contexts[1].recent, [
    { say: 'Stop. Stairs down.', secondsAgo: 1 },
    { say: 'Handrail on your right.', secondsAgo: 1 },
  ]);
  mock.timers.reset();
});

test('guides at a junction without nagging, and again when the goal changes', async () => {
  const { guard, said, contexts, frame } = setup();
  const junction = reading({ level: 'guide', kind: 'junction', say: 'Go left or right.' });
  await frame(junction);
  await frame(junction);
  assert.equal(said.length, 1);
  guard.setGoal('the exit');
  await frame({ ...junction, say: 'Exit is left. Turn left.' });
  assert.equal(contexts[2].goal, 'the exit');
  assert.deepEqual(said, ['guide:Go left or right.', 'guide:Exit is left. Turn left.']);
  mock.timers.reset();
});

test('a backup model may announce stairs, but not whether they go up or down', () => {
  const vetted = withoutDirection({ ...reading(), view: 'ok' as const, advice: 'Go up.' });
  assert.equal(vetted.say, 'Stop. Stairs.');
  assert.doesNotMatch(vetted.advice, /Go up/);
  const pole = reading({ kind: 'obstacle', say: 'Pole, left.' });
  assert.deepEqual(withoutDirection(pole), pole);
});
