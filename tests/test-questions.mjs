/** Questions from listeners: who may ask, how much, and what reaches the hosts. */
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { createQuestions, QUESTION_LIMITS } from '../server/lib/questions.js';

let server;
let base;
let questions;
let live;
let got;
let clock;
let address;

before(async () => {
  server = http.createServer((req, res) => { if (!questions.handle(req, res)) res.writeHead(418).end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections?.(); server.close(); });
beforeEach(() => {
  live = true;
  got = [];
  clock = 1_000_000;
  address = '192.0.2.1';
  questions = createQuestions({ isLive: () => live, onQuestion: (roomId, question) => got.push([roomId, question]), clientIp: () => address, now: () => clock });
});

const send = (body, path = '/api/live/show-1/questions') => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('a question reaches the hosts as plain text', async () => {
  const response = await send({ name: ' Ana\u202E ', text: 'Is it <b>legal</b>\n today?' });
  assert.equal(response.status, 201);
  const [[roomId, question]] = got;
  assert.equal(roomId, 'show-1');
  assert.deepEqual([question.name, question.text, question.at], ['Ana', 'Is it <b>legal</b> today?', clock]);
  assert.deepEqual(questions.waiting('show-1'), [question]);
  questions.done('show-1', question.id);
  assert.deepEqual(questions.waiting('show-1'), []);
});

test('nobody can ask a show that is off air', async () => {
  live = false;
  assert.equal((await send({ text: 'Hello?' })).status, 404);
  assert.equal(got.length, 0);
});

test('empty, broken and oversized questions are refused', async () => {
  for (const body of [{ text: '  ' }, { text: 5 }, {}, 'null', '{', { text: 'x', pad: 'y'.repeat(QUESTION_LIMITS.bodyBytes) }]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.equal(got.length, 0);
  assert.equal((await fetch(`${base}/api/live/show-1/questions`)).status, 405);
  assert.equal((await fetch(`${base}/api/live/show-1`)).status, 418, 'other addresses are not ours');
});

test('a long question is shortened, not refused', async () => {
  await send({ text: '🙂'.repeat(500) });
  assert.equal([...got[0][1].text].length, QUESTION_LIMITS.textLength);
});

test('one visitor can only ask a few at a time', async () => {
  for (let i = 0; i < QUESTION_LIMITS.perVisitor; i++) assert.equal((await send({ text: 'Why?' })).status, 201);
  assert.equal((await send({ text: 'Why?' })).status, 429);
  address = '192.0.2.2';
  assert.equal((await send({ text: 'Why?' })).status, 201);
  address = '192.0.2.1';
  clock += QUESTION_LIMITS.perVisitorMs + 1;
  assert.equal((await send({ text: 'Why?' })).status, 201);
});

test('a room holds a limited number, and forgets them when the show ends', async () => {
  for (let i = 0; i < QUESTION_LIMITS.perRoom + 5; i++) { address = `10.0.${i}.1`; await send({ text: `${i}` }); }
  assert.equal(questions.waiting('show-1').length, QUESTION_LIMITS.perRoom);
  assert.equal(questions.waiting('show-1')[0].text, '5', 'the oldest made room');
  questions.endRoom('show-1');
  assert.deepEqual(questions.waiting('show-1'), []);
});

test('one person with many addresses cannot push the others out', async () => {
  address = '198.51.100.1';
  await send({ text: 'a real one' });
  for (let i = 0; i < QUESTION_LIMITS.perRoom * 2; i++) { address = `2001:db8:1:${i.toString(16)}::1`; await send({ text: `flood ${i}` }); }
  address = '203.0.113.9';
  assert.equal((await send({ text: 'another real one' })).status, 201);
  const texts = questions.waiting('show-1').map(({ text }) => text);
  assert.equal(texts.length, QUESTION_LIMITS.perRoom);
  assert.ok(texts.includes('a real one') && texts.includes('another real one'));
  assert.ok(questions.waiting('show-1').every((question) => !JSON.stringify(question).includes('2001:db8')), 'addresses stay here');
});

test('another website cannot make its visitors ask', async () => {
  const response = await fetch(`${base}/api/live/show-1/questions`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"text":"Hi"}' });
  assert.equal(response.status, 415);
  assert.equal(got.length, 0);
});
