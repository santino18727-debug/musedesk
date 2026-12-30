import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as live from './live.js';

// Fausse socket : aucun test ne contacte le vrai relais.
const sockets = [];
class FakeSocket {
  static OPEN = 1;
  constructor() { this.readyState = 0; this.sent = []; sockets.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop(code = 1006) { this.readyState = 3; this.onerror?.({}); this.onclose?.({ code }); }
}
const last = () => sockets.at(-1);
const connect = () => { last().open(); last().receive({ t: 'welcome', peers: 0 }); };

let states;
const start = () => {
  states = [];
  live.createSession({ onStatus: (s) => states.push(s) }).catch(() => {});
};

beforeEach(() => {
  sockets.length = 0;
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { origin: 'http://test', pathname: '/' };
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});
afterEach(() => { live.close(); mock.timers.reset(); });

test('une session etablie qui tombe est annoncee coupee aussitot', () => {
  start(); connect();
  last().drop();
  assert.deepEqual(states, ['connecting', 'live', 'offline']);
});

test('elle se reconnecte seule et redevient en direct', () => {
  start(); connect();
  last().drop();
  mock.timers.tick(1500);
  assert.equal(sockets.length, 2);
  connect();
  assert.equal(states.at(-1), 'live');
});

test('relais eteint : le second echec dit injoignable, et les essais continuent', () => {
  start();
  last().drop();
  assert.equal(states.at(-1), 'connecting');
  mock.timers.tick(1500);
  last().drop();
  assert.equal(states.at(-1), 'offline');
  mock.timers.tick(3000);
  assert.equal(sockets.length, 3);
});

test('un relais muet ne laisse pas la connexion en suspens', () => {
  start();
  mock.timers.tick(10_000);  // 1er silence
  mock.timers.tick(1500);    // nouvel essai
  mock.timers.tick(10_000);  // 2e silence
  assert.equal(states.at(-1), 'offline');
});

test('un wifi qui tombe sans fermer la socket est detecte par le pong manquant', () => {
  start(); connect();
  mock.timers.tick(25_000);
  assert.equal(last().sent.at(-1).t, 'ping');
  last().receive({ t: 'pong' });
  mock.timers.tick(25_000);  // ping sans reponse
  assert.equal(states.at(-1), 'live');
  mock.timers.tick(25_000);
  assert.equal(states.at(-1), 'offline');
});

test('un relais qui ne repond jamais aux pings n est pas declare coupe', () => {
  start(); connect();
  mock.timers.tick(200_000);
  assert.equal(states.at(-1), 'live');
  assert.equal(sockets.length, 1);
});

test('terminer la session n annonce pas de coupure et ne reconnecte pas', () => {
  start(); connect();
  live.close();
  mock.timers.tick(60_000);
  assert.deepEqual(states, ['connecting', 'live']);
  assert.equal(sockets.length, 1);
});

test('un wifi mort juste apres une reconnexion est detecte', () => {
  start(); connect();
  last().receive({ t: 'pong' });
  last().drop();
  mock.timers.tick(1500);
  connect();                 // le ping de bienvenue reste sans reponse
  mock.timers.tick(25_000);
  assert.equal(states.at(-1), 'offline');
});

test('la fermeture tardive d une ancienne liaison ne coupe pas la nouvelle session', () => {
  start(); connect();
  const old = last();
  live.close();
  start(); connect();
  old.drop();
  assert.equal(states.at(-1), 'live');
  mock.timers.tick(5_000);
  assert.equal(sockets.length, 2);
});

test('une session rouverte ne recupere pas l attente de la precedente', () => {
  start();
  for (const wait of [1500, 3000, 7000]) { last().drop(); mock.timers.tick(wait); }
  live.close();
  start();
  const before = sockets.length;
  last().drop();
  mock.timers.tick(1500);
  assert.equal(sockets.length, before + 1);
});
