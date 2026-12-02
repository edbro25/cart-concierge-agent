// A shop that behaves, for tests and for a demonstration.
//
// Not a mock of a particular retailer — a reference implementation of the contract. A fork starts
// by reading this file to see the shape, then writes the real one beside it.
//
// It is deliberately small and deliberately honest about the three things a real shop does that
// are easy to forget: it charges what it charges rather than what was quoted, it adds things to
// that figure the catalogue never mentioned, and it usually has no tracking number at the moment
// the order is placed.

let orders = 0;

export function fakeShop({
  name = 'Example Shop',
  catalogue = CATALOGUE,
  tracking = false,
  refuse = false,
  // Postage, so the figure the shop reports is not the figure anybody could have worked out from
  // the catalogue. The agent must report this one and never compute its own.
  postage = 599,
  // A shop that will not say what it charged. Rare, and the agent has to survive it without
  // inventing a number — so it is a case the reference implementation can produce.
  silent = false,
} = {}) {
  return {
    name,

    async product(sku) {
      return catalogue[sku] || null;
    },

    async place(order) {
      if (refuse) throw new Error('the shop refused the order');
      const it = catalogue[order.sku];
      orders += 1;
      const ref = `EX-${String(orders).padStart(6, '0')}`;
      if (silent) return { order: ref };
      return {
        order: ref,
        // What was charged: the line, times the quantity, plus postage. Worked out here because
        // this is the only party entitled to work it out — the agent reports this figure and does
        // no arithmetic of its own on money.
        cents: it.cents * order.qty + postage,
        currency: it.currency,
        // Absent by default, which is the ordinary case: a shop knows the order before it knows
        // the parcel. A concierge that waited for one would never die.
        ...(tracking ? { tracking: `1Z${String(orders).padStart(10, '0')}` } : {}),
      };
    },
  };
}

export const CATALOGUE = {
  'nfl-jersey-home': {
    sku: 'nfl-jersey-home',
    title: 'Home Jersey',
    cents: 12999,
    currency: 'USD',
    sizes: ['S', 'M', 'L', 'XL', '2XL'],
  },
  'nfl-cap-sideline': {
    sku: 'nfl-cap-sideline',
    title: 'Sideline Cap',
    cents: 3499,
    currency: 'USD',
    sizes: [],
  },
};
