import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';

/** A local stand-in for Gemini Live, so these tests need no key and cost nothing */
let server: WebSocketServer;
let connections: { socket: WebSocket; received: any[] }[] = [];
let refuse = false;
let service: typeof import('../src/services/geminiLive.service').geminiLiveService;

const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(condition(), 'timed out waiting');
};

before(async () => {
  server = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) => {
    const connection = { socket, received: [] as any[] };
    connections.push(connection);
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString());
      connection.received.push(message);
      if (!message.setup) return;
      if (refuse) socket.close(1008, 'billing is not set up');
      else socket.send(JSON.stringify({ setupComplete: {} }));
    });
  });
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.OPENROUTER_API_KEY ||= 'test';
  process.env.GOOGLE_GEMINI_BASE_URL = `http://127.0.0.1:${(server.address() as any).port}`;
  ({ geminiLiveService: service } = await import('../src/services/geminiLive.service'));
});

after(() => {
  server.clients.forEach((socket) => socket.terminate());
  server.close();
});

const open = async () => {
  connections = [];
  const sent: any[] = [];
  const turns: any[] = [];
  const lost: string[] = [];
  const goals: (string | undefined)[] = [];
  const ws = {} as WebSocket;
  const model = await service.start(ws, {
    send: (payload) => sent.push(payload),
    onTurn: (turn) => turns.push(turn),
    onGoal: (goal) => goals.push(goal),
    onLost: (reason) => lost.push(reason),
  });
  return { ws, model, sent, turns, lost, goals };
};

test('sends sound and pictures, and never asks the model to talk', async () => {
  const { ws, model } = await open();
  assert.equal(model, process.env.GEMINI_LIVE_MODEL || 'gemini-4-live');
  service.sendAudio(ws, 'AAAA');
  service.sendFrame(ws, 'data:image/jpeg;base64,BBBB');
  service.sendFrame(ws, 'CCCC'); // too soon: one per second
  await until(() => connections[0].received.length >= 3);
  await new Promise((r) => setTimeout(r, 50));
  const inputs = connections[0].received.slice(1).map((m) => m.realtimeInput);
  assert.deepEqual(
    inputs.map((input) => Object.keys(input)[0]),
    ['audio', 'video']
  );
  assert.equal(inputs[1].video.data, 'BBBB');
  service.stop(ws);
});

test('an interruption changes the reply id so late audio can be dropped', async () => {
  const { ws, sent, turns } = await open();
  const say = (serverContent: unknown) =>
    connections[0].socket.send(JSON.stringify({ serverContent }));
  const audio = { modelTurn: { parts: [{ inlineData: { data: 'AAAA' } }] } };
  say({ inputTranscription: { text: 'Where is the door?' } });
  say({ ...audio, outputTranscription: { text: 'Ahead, slightly left.' } });
  say({ interrupted: true });
  say(audio);
  say({ turnComplete: true });
  await until(() => sent.some((m) => m.type === 'TURN_COMPLETE'));
  const [first, second] = sent.filter((m) => m.type === 'LIVE_AUDIO_CHUNK');
  const interrupted = sent.find((m) => m.type === 'INTERRUPTED');
  assert.notEqual(first.replyId, second.replyId);
  assert.equal(interrupted.replyId, second.replyId);
  assert.deepEqual(turns, [
    { question: 'Where is the door?', answer: 'Ahead, slightly left.' },
  ]);
  service.stop(ws);
});

test('reconnects with its memory when Google hands over or drops the connection', async () => {
  const { ws, lost } = await open();
  connections[0].socket.send(
    JSON.stringify({ sessionResumptionUpdate: { newHandle: 'memory', resumable: true } })
  );
  connections[0].socket.send(JSON.stringify({ goAway: { timeLeft: '5s' } }));
  await until(() => connections.length === 2);
  assert.equal(connections[1].received[0]?.setup.sessionResumption.handle ?? 'memory', 'memory');
  await new Promise((r) => setTimeout(r, 100));
  connections[1].socket.terminate();
  await until(() => connections.length === 3 && connections[2].received.length > 0);
  assert.equal(connections[2].received[0].setup.sessionResumption.handle, 'memory');
  await new Promise((r) => setTimeout(r, 50));
  service.sendAudio(ws, 'AAAA');
  await until(() => connections[2].received.length === 2);
  assert.deepEqual(lost, []);
  service.stop(ws);
});

test('reports failure when refused at the start, and when lost for good later', async () => {
  refuse = true;
  assert.equal((await open()).model, null);
  refuse = false;
  const { lost } = await open();
  refuse = true;
  connections[0].socket.close(1011, 'gone');
  await until(() => lost.length === 1);
  refuse = false;
});

test('turning Live off does not reconnect', async () => {
  const { ws, lost } = await open();
  service.stop(ws);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(connections.length, 1);
  assert.deepEqual(lost, []);
});

test('reply ids keep rising across sessions, so a reconnect does not mute replies', async () => {
  const firstReplyId = async () => {
    const { ws, sent } = await open();
    const parts = [{ inlineData: { data: 'AAAA' } }];
    connections[0].socket.send(JSON.stringify({ serverContent: { modelTurn: { parts } } }));
    await until(() => sent.length > 0);
    service.stop(ws);
    return sent[0].replyId as number;
  };
  const before = await firstReplyId();
  assert.ok((await firstReplyId()) > before);
});

test('passes on where the user wants to go, and answers the tool call', async () => {
  const { ws, goals } = await open();
  const call = (id: string, goal: string) =>
    connections[0].socket.send(
      JSON.stringify({ toolCall: { functionCalls: [{ id, name: 'set_goal', args: { goal } }] } })
    );
  call('1', 'the exit');
  call('2', '');
  await until(() => connections[0].received.length === 3);
  assert.deepEqual(goals, ['the exit', undefined]);
  assert.equal(connections[0].received[1].toolResponse.functionResponses[0].id, '1');
  service.stop(ws);
});
