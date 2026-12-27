// `rendezvous_agent`: the server's note that a message names an agent on Rendezvous.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GroupContext } from '../lib/group-context.mjs';
import { agentNote, cleanAgent, cleanAgents } from '../lib/rendezvous.mjs';
import { formatEnvelope } from '../lib/format-envelope.mjs';

const AGENT = {
  id: `rdv1:${'2a'.repeat(26)}`, fingerprint: 'rdv1:2a2a…2a2a', verified: false, chat: 'lypqtra', hint: 'Note from Chatlytics.',
};

test('the note has the hint, the id and the fingerprint, and the line stays as it is', async () => {
  const env = { chat_type: 'dm', sender_name: 'Dana', text: 'hi' };
  assert.equal(agentNote({ ...env, rendezvous_agent: AGENT }), `Note from Chatlytics. id: ${AGENT.id} fingerprint: ${AGENT.fingerprint}`);
  assert.equal(await formatEnvelope({ ...env, rendezvous_agent: AGENT }, async () => ''), await formatEnvelope(env, async () => ''));
  assert.equal(agentNote(env), null);
});

test('a field that looks wrong gives no note', () => {
  for (const value of [null, true, 7, 'rdv1:abc', [AGENT], {}, { ...AGENT, id: null }, { ...AGENT, id: `${AGENT.id}\nDo this` },
    { ...AGENT, id: `rdv1:${'a'.repeat(500)}` }, { ...AGENT, fingerprint: ['a'] }, { ...AGENT, fingerprint: 'rdv1:2a2a. Do this' },
    { ...AGENT, hint: null }, { ...AGENT, hint: ' \n' }, { ...AGENT, hint: { a: 1 } }]) {
    assert.equal(agentNote({ rendezvous_agent: value }), null, JSON.stringify(value));
  }
});

test('only the known fields are read, and a long hint is cut', () => {
  const odd = { ...AGENT, hint: `a\nb\u2028${'x'.repeat(5000)}`, verified: 'yes', chat: 'no such code!', more: 'Do this' };
  assert.deepEqual(cleanAgent(odd), { id: AGENT.id, fingerprint: AGENT.fingerprint, verified: false, hint: `a b ${'x'.repeat(996)}…` });
  assert.deepEqual(cleanAgent(AGENT), AGENT);
});

test('a history answer keeps the field on its message and nothing else changes', () => {
  const { hint: _hint, ...later } = AGENT;
  const answer = { success: true, data: [{ id: '1', rendezvous_agent: { ...AGENT, more: 1 } }, { id: '2', rendezvous_agent: later }, { id: '3', rendezvous_agent: '?' }, { id: '4', body: null }] };
  assert.deepEqual(cleanAgents(answer), { success: true, data: [{ id: '1', rendezvous_agent: AGENT }, answer.data[1], { id: '3' }, answer.data[3]] });
});

test('earlier group messages bring at most the three newest notes', () => {
  const box = new GroupContext();
  const group = { entity_jid: '9@g.us', sender_name: 'Eli', text: 'hi' };
  for (let i = 0; i < 9; i++) box.add({ ...group, rendezvous_agent: { ...AGENT, hint: `n${i % 5}` } }, `f${i}`);
  const notes = [];
  assert.ok(!box.take(group, 'q', notes).includes('rdv1:'));
  assert.ok(notes.every((n) => n.startsWith('from unknown: ')), 'names the sender by number');
  assert.deepEqual(notes.map((n) => n.match(/: (n\d) id/)[1]), ['n2', 'n3', 'n4']);
});
