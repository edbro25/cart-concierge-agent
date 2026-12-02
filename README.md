# Cart Concierge Agent

Checkout inside a SPAT live image. One agent per purchase, and the sale lands on the ledger.

A viewer reading an article presses **Buy** on a node in a SPAT frame. Instead of being sent to a
shop, they pick a size and settle up where they are. At the moment they commit, one Concierge is
spun up: it places the order with the retailer, reports the sale to SPAT, hands the tracking number
to the SPAT log, and finishes. It holds nothing afterwards.

The outcome that matters is the last one. Everything up to the shop door has always been
measurable — a view, a tap, a click out. What happened past it was modelled. This closes it: an
end-to-end purchase, counted.

## The shape

```
viewer presses Buy
   │
   │   GET /e/<photo>/go/<node>        SPAT mints a ref for this click
   ▼
Concierge spun up ──► retailer.product(sku)   is it still for sale?
   │                  retailer.place(order)   already settled; the shop says what it charged
   │
   │   POST /api/sold                  the sale, under the holder's secret
   ▼
ledger has it ──► receipt + tracking to the viewer, one line to the log ──► agent gone
```

### What it never does

**It never sees payment information, and it never holds or transfers money.** Not a precaution —
the thing that decides its shape. Three consequences, each enforced in code rather than documented
and hoped for:

- **It takes no instrument.** Not a card, not a token, not a customer id. The retailer is the
  merchant of record; the viewer settles with them; the agent is handed an opaque reference saying
  that happened, carries it to the partner API, and never reads it. An intent carrying a field
  named like an instrument — `card`, `token`, `pan`, `cvv`, `iban`, a dozen others — is refused by
  name, anywhere in the intent, before the shop is called.
- **It performs no arithmetic on money.** The figure that reaches the ledger is the figure the
  retailer says it charged. An agent that multiplies a quoted price by a quantity is guessing at
  somebody's revenue, and it is wrong the first time a shop applies tax, shipping, a discount or a
  partial fulfilment. A shop that will not say has a sale the agent reports as `unreported` rather
  than inventing a number for it.
- **It is never in the path of the money.** It orders, it reports, it writes one log line. If it
  dies mid-purchase nobody is out of pocket, because nothing it held was theirs.

### The order of the two side effects

That order is the whole design:

- **Placing happens first.** You cannot report a sale that has not occurred, and a ledger that
  counts intentions is worth less than one that counts nothing.
- **So the failure that matters is a placed order whose report does not land** — real money,
  missing from the ledger. That cannot be designed away: two systems, one of them somebody else's.
  It is named instead. The receipt comes back `ledger: "unreported"` carrying everything needed to
  say it again, and SPAT counts one order reference once per holder, so retrying a report is safe.
  Retrying the *purchase* is not, which is why `reportOnly` exists and why the agent never retries
  on its own.

## Forking this

You replace one file. Write a retailer adapter and wire it up; nothing else changes.

```js
import { concierge } from 'cart-concierge-agent';
import { makeSpat } from 'cart-concierge-agent/spat';
import { myShop } from './src/retailers/my-shop.js';

const receipt = await concierge({
  intent,                                     // what the viewer committed to
  retailer: myShop(),
  spat: makeSpat({ origin: 'https://spatemo.com', secret: process.env.SPAT_POSTBACK_SECRET }),
});
```

An adapter is two methods. The contract, with every field documented, is in
[`src/retailers/index.js`](src/retailers/index.js); a working reference implementation is
[`src/retailers/fake.js`](src/retailers/fake.js).

```js
{
  name: 'NFL Shop',
  async product(sku) { … },   // → { sku, title, cents, currency, sizes? } or null
  async place(order) { … },   // → { order, cents, currency, tracking? }
}
```

Deliberately two methods. The temptation is to let an adapter reach further — read the cart, cancel
the order, poll the shipment — and each of those pulls state into an agent whose whole point is
that it has none.

Three things the contract will not let you get wrong, because each has cost somebody real money:

- **`cents` is minor units.** `2499`, never `24.99`.
- **`place` must say what was charged** — quantity, tax, shipping and discounts already in it. The
  agent will not fall back to the catalogue price, so a shop that stays quiet has a sale that
  cannot be reported. That is deliberate: a guessed figure on the ledger is worse than a gap.
- **`place` throws only when no order exists.** The agent reads any throw as "nothing was bought".
  An adapter that cannot tell a refusal from a timeout should let the call succeed and report, not
  throw — a sale missing from the ledger is worse than one reported twice, which SPAT folds.

## Settlement

The agent is handed an order that is **already paid for**, and told only who took the money:

```js
settled: { by: 'nfl-shop', reference: 'ord_8f21…' }
```

Opaque, required, never parsed. Required because an order the agent cannot show was settled is an
order it has no business placing; opaque because the moment it means something here, this process
is in the payment path.

"Saved for their next checkout" therefore cannot live in this repository at all. It belongs to
whoever is the merchant of record: the viewer's details are held by the retailer or by a payment
provider the viewer deals with directly, and what comes back to SPAT is a reference. There is no
field here for a stored card, a stored token, or a customer id, and adding one would be a change to
what this agent is rather than a feature.

## What SPAT does and does not need to know

Nothing. The Concierge talks to SPAT through one endpoint that already existed for affiliate
networks, because when the agent finishes an order it is in exactly a network's position: it knows
the click's name, it holds the holder's secret, and it is the only party that can say a sale
happened.

```
POST /api/sold
Authorization: Bearer <the holder's postback secret>

{ "ref": "<16 chars>", "order": "<the shop's reference>", "cents": 25998, "currency": "USD" }
```

The secret is the holder's, set by their desk, and a holder that has not set one accepts no reports
at all. It belongs in the environment of whoever runs the agent and **must never reach a browser.**

## Running the tests

```
npm test
```

Thirteen tests over the agent's own behaviour, against a stub that answers the way `/api/sold`
answers. The stub is not a stand-in for SPAT — it is there so the agent's branches can be driven
without a database. The end-to-end check runs the agent against a real SPAT with real migrations,
a real click and the real endpoint, and reads the ledger row back out of the database afterwards.

## Status

Stage one. The ledger loop is real and verified end to end; the checkout a viewer sees, the stored
payment details, and the NFL Shop adapter are not built yet.

One thing worth settling before the real adapter is written: most retail APIs let a partner read a
catalogue and attribute a sale, but will not let a third party take payment and place the order. If
that is where the partnership lands, the Concierge becomes a cart-builder that hands off a prefilled
cart — still inside the frame, still ledgered, but not your checkout. The contract above survives
either answer; `place` returns the shop's reference either way.
