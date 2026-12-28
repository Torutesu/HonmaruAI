import assert from 'node:assert/strict';
import {test} from 'vitest';
import {announceFileChanged} from '../src/harness/fileEvents.js';

async function overwriteFanout({failBatch, failure} = {}) {
  const recipients = Array.from({length: 601}, (_, index) => ({login: `member-${index}`}));
  const batches = [];
  const delivered = [];
  const inFlightAtStart = [];
  let active = 0;
  const env = {
    DB: {prepare: () => ({bind: () => ({all: async () => ({results: recipients})})})},
    ORG_RELAY: {
      idFromName: orgId => orgId,
      get: () => ({async fetch(_url, init) {
        const {deliveries} = JSON.parse(init.body);
        const index = batches.length;
        batches.push(deliveries);
        inFlightAtStart.push(++active);
        // Let other requests start while this batch is in flight.
        try {
          await Promise.resolve();
          if (index === failBatch && failure === 'before delivery') throw new Error('Relay disconnected');
          if (index === failBatch && failure === 'unavailable') return new Response(null, {status: 503});
          delivered.push(...deliveries.map(item => item.to));
          if (index === failBatch && failure === 'after delivery') throw new Error('Relay response lost');
          return new Response(null, {status: 200});
        } finally {
          active--;
        }
      }}),
    },
  };

  await announceFileChanged(env, 'workspace', 'file', {overwrite: true});

  assert.equal(active, 0);
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 100, 100, 100, 100, 1]);
  const logins = recipients.map(item => item.login);
  assert.deepEqual(batches.flat().map(item => item.to), logins);
  return {inFlightAtStart, delivered, logins};
}

test('overwrite fan-out waits for one success before overlapping at most two batches', async () => {
  const {inFlightAtStart, delivered, logins} = await overwriteFanout();
  assert.deepEqual(inFlightAtStart, [1, 1, 2, 1, 2, 1, 2]);
  assert.deepEqual(delivered, logins);
});

test('overwrite fan-out sends the remaining batches one at a time after the first failure', async () => {
  const early = await overwriteFanout({failBatch: 0, failure: 'before delivery'});
  assert.deepEqual(early.inFlightAtStart, [1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(early.delivered, early.logins.slice(100));

  const midway = await overwriteFanout({failBatch: 2, failure: 'unavailable'});
  assert.deepEqual(midway.inFlightAtStart, [1, 1, 2, 1, 1, 1, 1]);
  assert.deepEqual(midway.delivered, [...midway.logins.slice(0, 200), ...midway.logins.slice(300)]);
});

test('overwrite fan-out does not replay a batch when a relay reply is lost', async () => {
  const {inFlightAtStart, delivered, logins} = await overwriteFanout({failBatch: 2, failure: 'after delivery'});
  assert.deepEqual(inFlightAtStart, [1, 1, 2, 1, 1, 1, 1]);
  assert.deepEqual(delivered, logins);
});
