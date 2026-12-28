import assert from 'node:assert/strict';
import {test} from 'vitest';
import {announceFileChanged} from '../src/harness/fileEvents.js';

test('overwrite invalidations use bounded batches and continue after a relay failure', async () => {
  const recipients = Array.from({length: 501}, (_, index) => ({login: `member-${index}`}));
  const batches = [];
  const delivered = [];
  let active = 0;
  let peak = 0;
  const env = {
    DB: {prepare: () => ({bind: () => ({all: async () => ({results: recipients})})})},
    ORG_RELAY: {
      idFromName: orgId => orgId,
      get: () => ({async fetch(_url, init) {
        const {deliveries} = JSON.parse(init.body);
        const index = batches.length;
        batches.push(deliveries);
        peak = Math.max(peak, ++active);
        // Let other requests start while this batch is in flight.
        await Promise.resolve();
        active--;
        if (index === 1) throw new Error('Relay disconnected');
        delivered.push(...deliveries.map(item => item.to));
        return new Response(null, {status: 200});
      }}),
    },
  };

  await announceFileChanged(env, 'workspace', 'file', {overwrite: true});

  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 100, 100, 100, 1]);
  assert.deepEqual(batches.flat().map(item => item.to), recipients.map(item => item.login));
  assert.deepEqual(delivered, recipients.filter((_, index) => index < 100 || index >= 200).map(item => item.login));
});
