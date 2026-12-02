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
  // Who took the money, and their word that they did. Not an instrument: see the top of agent.js.
  settled: { by: 'example-shop', reference: 'settled_abc123' },
};

test('one purchase, and the sale is on the ledger', async () => {
  const { spat, sent } = spatThatSays({ ok: true, counted: true, already: false });
  const got = await concierge({ intent: buying, retailer: fakeShop(), spat, log: quiet });

  assert.equal(got.ledger, 'counted');
  // The shop's figure, postage included — not 12999, which is what the catalogue says and what an
  // agent doing its own arithmetic would have reported.
  assert.equal(got.cents, 12999 + 599);
  assert.equal(got.currency, 'USD');
  assert.equal(got.settledBy, 'example-shop');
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
  assert.equal(sent[0].cents, 12999 + 599);
  assert.equal(sent[0].currency, 'USD');
  assert.equal(sent[0].auth, `Bearer ${'x'.repeat(32)}`);
});

test('the money on the ledger is the shop\u2019s figure and never the agent\u2019s', async () => {
  // The agent does no arithmetic on money. Proved by giving the shop a figure nothing else could
  // have produced: not the catalogue price, not the catalogue price times the quantity.
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  const odd = fakeShop({ postage: 1234 });
  const got = await concierge({ intent: { ...buying, qty: 3 }, retailer: odd, spat, log: quiet });

  assert.equal(got.cents, 12999 * 3 + 1234);
  assert.equal(sent[0].cents, 12999 * 3 + 1234);
  assert.notEqual(got.cents, 12999);
  assert.notEqual(got.cents, 12999 * 3, 'the agent worked the price out for itself');
});

test('a shop that will not say what it charged has a sale that cannot be reported', async () => {
  // The alternative is to fall back to the catalogue price, which is the agent guessing at
  // somebody's revenue. It refuses, keeps the order, and says why.
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  const got = await concierge({
    intent: buying, retailer: fakeShop({ silent: true }), spat, log: quiet,
  });

  assert.equal(got.ledger, 'unreported');
  assert.match(got.why, /did not say what it charged/);
  assert.equal(got.cents, null);
  assert.equal(got.currency, null);
  // The order still happened and is still named. It is a reconciliation problem, not a lost sale.
  assert.match(got.order, /^EX-\d{6}$/);
  assert.equal(sent.length, 0, 'a figure the shop never gave was reported anyway');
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
  assert.equal(got.cents, 12999 + 599);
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
  // An order nobody will say was settled is an order this agent has no business placing.
  await no({ ...buying, settled: undefined });
  await no({ ...buying, settled: { by: 'example-shop' } });
  await no({ ...buying, settled: { reference: 'settled_abc123' } });
  await no({ ...buying, settled: { by: 'example-shop', reference: 'x'.repeat(201) } });
});

test('nothing that looks like an instrument gets as far as the shop', async () => {
  // This agent never sees payment information and never holds or transfers money. Enforced by
  // name, over the whole intent, because the point of a public forkable repository is that
  // somebody will try it and the process should be unable to accept it.
  const { spat, sent } = spatThatSays({ ok: true, counted: true });
  let placed = 0;
  const watched = { ...fakeShop(), place: async (o) => { placed += 1; return fakeShop().place(o); } };

  const tries = [
    { card: '4242424242424242' },
    { cardNumber: '4242424242424242' },
    { number: '4242424242424242' },
    { pan: '4242424242424242' },
    { cvv: '123' },
    { cvc: '123' },
    { exp: '12/29' },
    { expiry: '12/29' },
    { token: 'tok_live_abc' },
    { payment: { token: 'tok_live_abc' } },
    { paymentMethod: 'pm_abc' },
    { account: '12345678' },
    { iban: 'GB33BUKB20201555555555' },
    { routing: '021000021' },
    { sortCode: '20-20-15' },
  ];
  for (const extra of tries) {
    await assert.rejects(
      () => concierge({ intent: { ...buying, ...extra }, retailer: watched, spat, log: quiet }),
      (e) => e instanceof IntentError && /never sees payment information/.test(e.message),
      `${Object.keys(extra)[0]} was allowed through`,
    );
  }
  // And smuggled one level down, where the agent was not looking for it.
  for (const extra of [
    { buyer: { email: 'viewer@example.com', card: '4242424242424242' } },
    { settled: { by: 's', reference: 'r', token: 'tok_live_abc' } },
  ]) {
    await assert.rejects(
      () => concierge({ intent: { ...buying, ...extra }, retailer: watched, spat, log: quiet }),
      (e) => e instanceof IntentError && /never sees payment information/.test(e.message),
    );
  }
  assert.equal(placed, 0, 'an order carrying an instrument reached the shop');
  assert.equal(sent.length, 0);
});

test('the field it refuses is named, so a caller can fix it', async () => {
  const { spat } = spatThatSays({ ok: true, counted: true });
  await assert.rejects(
    () => concierge({
      intent: { ...buying, pan: '4242424242424242' }, retailer: fakeShop(), spat, log: quiet,
    }),
    (e) => /\u2018pan\u2019/.test(e.message),
  );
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
