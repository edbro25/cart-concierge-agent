import { test } from 'node:test';
import assert from 'node:assert/strict';
import { concierge, reportOnly, IntentError } from '../src/agent.js';
import { makeSpat, SpatError } from '../src/spat.js';
import { fakeShop } from '../src/retailers/fake.js';
import { checkRetailer } from '../src/retailers/index.js';

const REF = 'A1b2C3d4E5f6G7h8';
const quiet = () => {};

// A stand-in for SPAT's /api/sold, answering the way it answers. Not a stand-in for SPAT: the
// end-to-end check runs against a real one, and this is here so the agent's own branches can be
// driven without a database.
function spatThatSays(reply, status = 200) {
  const sent = [];
  const spat = makeSpat({
    origin: 'https://spat.example',
    secret: 'x'.repeat(32),
    fetch: async (url, opts) => {
      sent.push({ url, ...JSON.parse(opts.body), auth: opts.headers.authorization });
      return { ok: status < 400, status, json: async () => reply };
    },
  });
  return { spat, sent };
}

const buying = {
  ref: REF,
  sku: 'nfl-jersey-home',
  size: 'L',
  qty: 1,
  buyer: { email: 'viewer@example.com', name: 'A Viewer' },
  payment: { token: 'tok_provider_123' },
};

test('one purchase, and the sale is on the ledger', async () => {
  const { spat, sent } = spatThatSays({ ok: true, counted: true, already: false });
  const got = await concierge({ intent: buying, retailer: fakeShop(), spat, log: quiet });

  assert.equal(got.ledger, 'counted');
  assert.equal(got.cents, 12999);
  assert.equal(got.currency, 'USD');
  assert.equal(got.ref, REF);
  assert.match(got.order, /^EX-\d{6}$/);
  // No tracking yet is the ordinary case, and is said as null rather than left out.
  assert.equal(got.tracking, null);

  // And what SPAT was told: the click's name, the shop's reference, the money, under the holder's
  // secret as a bearer token.
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://spat.example/api/sold');
  assert.equal(sent[0].ref, REF);
  assert.equal(sent[0].order, got.order);
  assert.equal(sent[0].cents, 12999);
  assert.equal(sent[0].currency, 'USD');
  assert.equal(sent[0].auth, `Bearer ${'x'.repeat(32)}`);
});

test('the quantity is on the sale, not left to whoever reads it', async () => {
  // A shop that answers with a unit price while the agent reports a total is how a ledger comes
  // to under-report its own revenue by a factor of the basket size.
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  const got = await concierge({
    intent: { ...buying, qty: 3 }, retailer: fakeShop(), spat, log: quiet,
  });
  assert.equal(got.cents, 12999 * 3);
  assert.equal(sent[0].cents, 12999 * 3);
});

test('a sale SPAT has already counted is a success, not a problem', async () => {
  const { spat } = spatThatSays({ ok: true, counted: false, already: true });
  const got = await concierge({ intent: buying, retailer: fakeShop(), spat, log: quiet });
  assert.equal(got.ledger, 'already');
  assert.ok(!got.why, 'an already-counted sale was reported as a failure');
});

test('a placed order whose report fails is kept, named, and can be said again', async () => {
  // The one failure this design cannot remove: the viewer has bought something and the ledger does
  // not know. It must never look like a failed purchase.
  const { spat } = spatThatSays({ error: 'db_unavailable' }, 503);
  const got = await concierge({ intent: buying, retailer: fakeShop(), spat, log: quiet });

  assert.equal(got.ledger, 'unreported');
  assert.equal(got.why, 'db_unavailable');
  // Everything needed to report it again, so nothing has to be reconstructed from a log.
  assert.equal(got.ref, REF);
  assert.match(got.order, /^EX-\d{6}$/);
  assert.equal(got.cents, 12999);
  assert.equal(got.currency, 'USD');

  // And said again, once SPAT is back. Safe because SPAT counts one order reference once.
  const back = spatThatSays({ ok: true, counted: true });
  const landed = await reportOnly({
    spat: back.spat,
    sale: { ref: got.ref, order: got.order, cents: got.cents, currency: got.currency },
  });
  assert.equal(landed, 'counted');
  assert.equal(back.sent[0].order, got.order);
});

test('the log line carries the tracking number and whether the ledger has it', async () => {
  const lines = [];
  const { spat } = spatThatSays({ ok: true, counted: true });
  await concierge({
    intent: buying, retailer: fakeShop({ tracking: true }), spat, log: (e) => lines.push(e),
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0].tracking, /^1Z\d{10}$/);
  assert.equal(lines[0].ledger, 'counted');
  assert.equal(lines[0].ref, REF);
  assert.ok(Date.parse(lines[0].at), 'the log line was not stamped');
});

test('a log that throws does not cost the viewer their receipt', async () => {
  const { spat } = spatThatSays({ ok: true, counted: true });
  const got = await concierge({
    intent: buying, retailer: fakeShop(), spat, log: () => { throw new Error('no disk'); },
  });
  assert.equal(got.ledger, 'counted');
});

test('a shop that refuses leaves nothing on the ledger', async () => {
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  await assert.rejects(
    () => concierge({ intent: buying, retailer: fakeShop({ refuse: true }), spat, log: quiet }),
    /refused the order/,
  );
  assert.equal(sent.length, 0, 'a sale that never happened was reported');
});

test('what is no longer for sale is said before the card is touched', async () => {
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  let placed = 0;
  const gone = { ...fakeShop(), place: async () => { placed += 1; return { order: 'X' }; } };

  await assert.rejects(
    () => concierge({ intent: { ...buying, sku: 'not-a-thing' }, retailer: gone, spat, log: quiet }),
    (e) => e instanceof IntentError && /not for sale/.test(e.message),
  );
  await assert.rejects(
    () => concierge({ intent: { ...buying, size: '6XL' }, retailer: gone, spat, log: quiet }),
    (e) => e instanceof IntentError && /size is not for sale/.test(e.message),
  );
  assert.equal(placed, 0, 'an order was placed for something that was not for sale');
  assert.equal(sent.length, 0);
});

test('a purchase is refused before it starts when it is missing what it needs', async () => {
  const { spat } = spatThatSays({ ok: true, counted: true });
  const no = (intent) => assert.rejects(
    () => concierge({ intent, retailer: fakeShop(), spat, log: quiet }),
    (e) => e instanceof IntentError && e.code === 'bad_intent',
  );
  await no({ ...buying, ref: 'too-short' });
  await no({ ...buying, ref: undefined });
  await no({ ...buying, sku: '' });
  await no({ ...buying, qty: 0 });
  await no({ ...buying, qty: 1.5 });
  await no({ ...buying, qty: 999 });
  await no({ ...buying, buyer: { email: 'not-an-address' } });
  await no({ ...buying, payment: {} });
});

test('a card never gets as far as the shop', async () => {
  // Said out loud because this repository is public and somebody will try it. Storing a viewer's
  // details for next time means storing the provider's customer id, not this.
  const { spat } = spatThatSays({ ok: true, counted: true });
  for (const payment of [
    { token: 't', card: '4242424242424242' },
    { token: 't', number: '4242424242424242' },
    { token: 't', pan: '4242424242424242' },
  ]) {
    await assert.rejects(
      () => concierge({ intent: { ...buying, payment }, retailer: fakeShop(), spat, log: quiet }),
      (e) => e instanceof IntentError && /never takes a card/.test(e.message),
    );
  }
});

test('a half-written adapter is caught when it is wired up, not in front of a viewer', () => {
  assert.throws(() => checkRetailer(null), /a retailer is an object/);
  assert.throws(() => checkRetailer({ product: () => {}, place: () => {} }), /needs name/);
  assert.throws(() => checkRetailer({ name: 'S', place: () => {} }), /needs product/);
  assert.throws(() => checkRetailer({ name: 'S', product: () => {} }), /needs place/);
  assert.equal(checkRetailer(fakeShop()).name, 'Example Shop');
});

test('the holder’s secret is required to even construct a reporter', () => {
  assert.throws(() => makeSpat({ secret: 'x'.repeat(32) }), /needs an origin/);
  assert.throws(() => makeSpat({ origin: 'https://spat.example' }), /postback secret/);
  // A trailing slash on the origin must not produce a double slash in the path.
  const { origin } = makeSpat({ origin: 'https://spat.example/', secret: 'x'.repeat(32) });
  assert.equal(origin, 'https://spat.example');
});

test('SPAT’s own refusal is carried through by name', async () => {
  const { spat } = spatThatSays({ error: 'no_secret_set' }, 403);
  await assert.rejects(
    () => spat.reportOrder({ ref: REF, order: 'X', cents: 1, currency: 'USD' }),
    (e) => e instanceof SpatError && e.code === 'no_secret_set' && e.status === 403,
  );
});
