import { checkRetailer } from './retailers/index.js';

// One purchase, start to finish, and then gone.
//
// A plain function and not a class, deliberately. The agent is spun up when a viewer commits to a
// buy and is finished when the receipt is returned: it holds no state across orders, keeps no
// cache, opens no connection it does not close, and there is nothing to shut down afterwards.
// Written as a class it would grow a field, and a field is a thing that outlives the purchase.
//
// The order of the two side effects is the only real decision in this file.
//
//   Placing happens first. You cannot report a sale that has not occurred, and a ledger that
//   counts intentions is worth less than one that counts nothing.
//
//   So the failure that matters is a placed order whose report does not land: real money, missing
//   from the ledger. It cannot be designed away — two systems, one of them somebody else's — so it
//   is named instead. The receipt says `ledger: 'unreported'` and carries everything needed to say
//   it again, and SPAT's postback counts one order reference once however often it arrives. A
//   caller that retries a report is safe; a caller that retries the whole purchase is not, which
//   is why `reportOnly` exists and why this function does not retry on its own.

const EMAIL = /^[^@\s]+@[^@\s.]+\.[^@\s]+$/;

export class IntentError extends Error {
  constructor(why) {
    super(why);
    this.code = 'bad_intent';
  }
}

// Checked before the shop is called and before a card is touched. Everything here is a mistake
// somebody can still fix; everything after here costs money to undo.
function readIntent(intent) {
  const it = intent || {};
  const ref = String(it.ref || '').trim();
  if (!/^[A-Za-z0-9]{16}$/.test(ref)) throw new IntentError('a purchase needs the click it came from');
  const sku = String(it.sku || '').trim();
  if (!sku) throw new IntentError('a purchase needs something to buy');
  const qty = Number(it.qty ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new IntentError('a strange quantity');
  const email = String(it.buyer?.email || '').trim();
  if (!EMAIL.test(email)) throw new IntentError('a purchase needs somewhere to send the receipt');
  if (!it.payment?.token) throw new IntentError('a purchase needs a payment token');
  // Said plainly because this is a public repository and somebody will try it. A card number
  // reaching this process is a breach whether or not the order succeeds.
  if (it.payment.card || it.payment.number || it.payment.pan) {
    throw new IntentError('this agent never takes a card — send a provider token');
  }
  return {
    ref,
    sku,
    qty,
    size: it.size ? String(it.size).trim() : undefined,
    buyer: { email, name: it.buyer?.name ? String(it.buyer.name) : undefined, ship: it.buyer?.ship },
    payment: { token: String(it.payment.token) },
  };
}

/**
 * Spin one up, buy one thing, write it to the ledger, finish.
 *
 * @param {object} args
 * @param {object} args.intent      What the viewer committed to. See readIntent.
 * @param {import('./retailers/index.js').Retailer} args.retailer
 * @param {{ reportOrder: Function }} args.spat
 * @param {(e: object) => void} [args.log]  Where the SPAT log line goes. Defaults to stdout.
 */
export async function concierge({ intent, retailer, spat, log = line } = {}) {
  const started = Date.now();
  const shop = checkRetailer(retailer);
  const want = readIntent(intent);

  // What is actually for sale, asked before payment rather than after. A viewer whose size sold
  // out while they were typing their address should hear it from us, not from a declined charge.
  const product = await shop.product(want.sku);
  if (!product) throw new IntentError('that is not for sale any more');
  if (want.size && product.sizes?.length && !product.sizes.includes(want.size)) {
    throw new IntentError('that size is not for sale any more');
  }

  const placed = await shop.place({
    sku: want.sku, size: want.size, qty: want.qty,
    buyer: want.buyer, payment: want.payment, ref: want.ref,
  });
  if (!placed?.order) throw new Error('the shop placed an order without naming it');

  // From here the viewer has bought something, so nothing below is allowed to throw. A report that
  // does not land is a line in the log and a flag on the receipt, never a lost order.
  const sale = {
    ref: want.ref,
    order: String(placed.order),
    cents: Number(placed.cents ?? product.cents * want.qty),
    currency: String(placed.currency || product.currency || '').toUpperCase(),
  };

  let ledger = 'unreported';
  let why = null;
  try {
    const said = await spat.reportOrder(sale);
    ledger = said.counted ? 'counted' : said.already ? 'already' : 'unreported';
  } catch (err) {
    why = err.code || err.message;
  }

  const receipt = {
    ref: want.ref,
    shop: shop.name,
    order: sale.order,
    cents: sale.cents,
    currency: sale.currency,
    tracking: placed.tracking || null,
    ledger,
    ...(why ? { why } : {}),
    tookMs: Date.now() - started,
  };

  // The hand-off. One line, after the fact, carrying the tracking number and whether the ledger
  // has it — which is the line somebody reads at the end of the month when a shop's own total and
  // the ledger's disagree. Allowed to fail without taking the receipt with it.
  try { log({ at: new Date().toISOString(), ...receipt }); } catch { /* a log is not an order */ }
  return receipt;
}

// Reporting a sale that was placed but never counted. Safe to call as often as you like: SPAT
// counts one order reference once per holder, so a second report of the same sale is answered as
// though it had just landed.
export async function reportOnly({ spat, sale }) {
  const said = await spat.reportOrder(sale);
  return said.counted ? 'counted' : said.already ? 'already' : 'unreported';
}

function line(e) {
  process.stdout.write(`${JSON.stringify(e)}\n`);
}
