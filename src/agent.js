import { checkRetailer } from './retailers/index.js';

// One purchase, start to finish, and then gone.
//
// A plain function and not a class, deliberately. The agent is spun up when a viewer commits to a
// buy and is finished when the receipt is returned: it holds no state across orders, keeps no
// cache, opens no connection it does not close, and there is nothing to shut down afterwards.
// Written as a class it would grow a field, and a field is a thing that outlives the purchase.
//
// --- what this agent is not allowed to do ------------------------------------------------------
//
// It never sees payment information, and it never holds or transfers money. Not as a precaution —
// as the thing that decides its shape. Three consequences, each enforced below rather than
// documented and hoped for:
//
//   It takes no instrument. Not a card, not a token, not a customer id. The viewer settles with
//   whoever is selling — the retailer is the merchant of record — and the agent is handed an
//   opaque reference saying that happened. It passes that to the partner API and never reads it.
//
//   It performs no arithmetic on money. The figure that reaches the ledger is the figure the
//   retailer says it charged, read back from them. An agent that multiplies a quoted price by a
//   quantity is guessing at somebody's revenue, and it will be wrong the first time a shop applies
//   tax, shipping, a discount or a partial fulfilment.
//
//   It is never in the path of the money. It orders, it reports, it writes a log line. If it dies
//   mid-purchase nobody is out of pocket, because nothing it was holding was theirs.
//
// --- the order of the two side effects ---------------------------------------------------------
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
const REF = /^[A-Za-z0-9]{16}$/;

// Field names that mean somebody is trying to hand this agent an instrument. Refused by name, at
// the door, before a shop is called — because this repository is public, it is forked, and the
// cheapest way to keep a card out of a log is to make the process unable to accept one.
const NEVER = ['card', 'cardNumber', 'number', 'pan', 'cvv', 'cvc', 'exp', 'expiry',
  'token', 'payment', 'paymentMethod', 'account', 'iban', 'routing', 'sortCode'];

export class IntentError extends Error {
  constructor(why) {
    super(why);
    this.code = 'bad_intent';
  }
}

// Checked before the shop is called. Everything here is a mistake somebody can still fix;
// everything after here has consequences at a retailer.
function readIntent(intent) {
  const it = intent || {};

  // The instrument check runs first and over the whole intent, not over one expected field. A
  // caller who puts a card where the agent was not looking is the case this has to catch.
  for (const where of [it, it.buyer, it.settled]) {
    if (!where || typeof where !== 'object') continue;
    for (const k of NEVER) {
      if (k in where) {
        throw new IntentError(
          `this agent never sees payment information — remove ‘${k}’`);
      }
    }
  }

  const ref = String(it.ref || '').trim();
  if (!REF.test(ref)) throw new IntentError('a purchase needs the click it came from');
  const sku = String(it.sku || '').trim();
  if (!sku) throw new IntentError('a purchase needs something to buy');
  const qty = Number(it.qty ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new IntentError('a strange quantity');
  const email = String(it.buyer?.email || '').trim();
  if (!EMAIL.test(email)) throw new IntentError('a purchase needs somewhere to send the receipt');

  // Who took the money, and their word that they did. Opaque: the agent carries it to the partner
  // API and never parses, stores or interprets it. Required, because an order the agent cannot
  // show was settled is an order it has no business placing.
  const by = String(it.settled?.by || '').trim();
  const reference = String(it.settled?.reference || '').trim();
  if (!by || !reference) {
    throw new IntentError('a purchase needs to say who settled it, and their reference');
  }
  if (reference.length > 200) throw new IntentError('a strange settlement reference');

  return {
    ref,
    sku,
    qty,
    size: it.size ? String(it.size).trim() : undefined,
    buyer: { email, name: it.buyer?.name ? String(it.buyer.name) : undefined, ship: it.buyer?.ship },
    settled: { by, reference },
  };
}

/**
 * Spin one up, order one thing that is already paid for, write it to the ledger, finish.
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

  // What is actually for sale, asked before the order rather than after. A viewer whose size sold
  // out while they were typing their address should hear it from us, not from a refused order.
  const product = await shop.product(want.sku);
  if (!product) throw new IntentError('that is not for sale any more');
  if (want.size && product.sizes?.length && !product.sizes.includes(want.size)) {
    throw new IntentError('that size is not for sale any more');
  }

  const placed = await shop.place({
    sku: want.sku, size: want.size, qty: want.qty,
    buyer: want.buyer, settled: want.settled, ref: want.ref,
  });
  if (!placed?.order) throw new Error('the shop placed an order without naming it');

  // What the shop says it charged. Taken from them and not worked out here: see the note at the
  // top of this file. A shop that will not say is a shop whose sale this agent cannot report, and
  // that is said out loud rather than papered over with the price from the catalogue.
  const cents = Number(placed.cents);
  const currency = String(placed.currency || '').toUpperCase();
  const whole = Number.isInteger(cents) && cents >= 0 && /^[A-Z]{3}$/.test(currency);

  // From here the viewer has bought something, so nothing below is allowed to throw. A report that
  // does not land is a line in the log and a flag on the receipt, never a lost order.
  const sale = { ref: want.ref, order: String(placed.order), cents, currency };

  let ledger = 'unreported';
  let why = null;
  if (!whole) {
    why = 'the shop did not say what it charged';
  } else {
    try {
      const said = await spat.reportOrder(sale);
      ledger = said.counted ? 'counted' : said.already ? 'already' : 'unreported';
    } catch (err) {
      why = err.code || err.message;
    }
  }

  const receipt = {
    ref: want.ref,
    shop: shop.name,
    order: sale.order,
    ...(whole ? { cents, currency } : { cents: null, currency: null }),
    tracking: placed.tracking || null,
    settledBy: want.settled.by,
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
