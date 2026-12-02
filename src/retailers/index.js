// What a retailer has to be able to do, and nothing else.
//
// This is the file a client forks. Everything else in this repository is about talking to SPAT,
// which is the same for everybody; this is about talking to a shop, which is different for
// everybody. A fork replaces one of these and changes nothing else.
//
// Deliberately two methods. The temptation is to let an adapter reach further — read the cart,
// cancel the order, poll the shipment — and every one of those pulls state into an agent whose
// whole point is that it does not have any. An adapter answers what is for sale and places one
// order. What happens to that order afterwards belongs to the shop and to the tracking number.

/**
 * @typedef {object} Retailer
 * @property {string} name
 *   Said out loud in the receipt and on the ledger. The shop's name, not the adapter's.
 *
 * @property {(sku: string) => Promise<Product|null>} product
 *   What is for sale under this code, or null if nothing is. Called before payment is taken, so
 *   that a viewer who picked a size that sold out while they were typing finds out from us rather
 *   than from a failed charge. Null is an ordinary answer, not an error.
 *
 * @property {(order: Order) => Promise<Placed>} place
 *   Place it. Throws to refuse — the agent treats any throw as "no order exists", which is the
 *   only safe reading. An adapter that throws after the shop has in fact taken the order will
 *   produce a sale missing from the ledger, so an adapter that cannot tell the difference should
 *   let the call fail open and report rather than throw.
 */

/**
 * @typedef {object} Product
 * @property {string} sku
 * @property {string} title       What the viewer sees on the card.
 * @property {number} cents       Minor units. Never a float: 2499, not 24.99.
 * @property {string} currency    Three letters, uppercase. SPAT rejects anything else.
 * @property {string[]} [sizes]   Empty or absent for a product with one size.
 */

/**
 * @typedef {object} Order
 * @property {string} sku
 * @property {string} [size]
 * @property {number} qty
 * @property {{ email: string, name?: string, ship?: object }} buyer
 * @property {{ token: string }} payment
 *   A payment-provider token and never a card. Nothing in this repository should ever be able to
 *   hold a card number: it is public, it is forked, and a repository that can hold one eventually
 *   holds one in a log. Storing a viewer's details for next time means storing the provider's
 *   customer id, which is useless to anybody who steals it.
 * @property {string} ref
 *   The SPAT click this order came from. Passed to the shop so that the shop's own records and
 *   the ledger can be reconciled by hand later if they ever disagree.
 */

/**
 * @typedef {object} Placed
 * @property {string} order       The shop's reference. What the ledger is keyed on.
 * @property {number} cents       What was actually charged, which is not always what was quoted.
 * @property {string} currency
 * @property {string} [tracking]  Handed to the SPAT log if there is one yet. Usually there is not.
 */

export const REQUIRED = ['name', 'product', 'place'];

// Said at startup rather than at the first order. A fork with a half-written adapter should fail
// when it is wired up, not in front of a viewer holding a credit card.
export function checkRetailer(it) {
  if (!it || typeof it !== 'object') throw new TypeError('a retailer is an object');
  for (const k of REQUIRED) {
    if (k === 'name' ? typeof it.name !== 'string' || !it.name : typeof it[k] !== 'function') {
      throw new TypeError(`a retailer needs ${k}`);
    }
  }
  return it;
}
