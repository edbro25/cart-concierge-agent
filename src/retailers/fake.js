// A shop that behaves, for tests and for a demonstration.
//
// Not a mock of a particular retailer — a reference implementation of the contract. A fork starts
// by reading this file to see the shape, then writes the real one beside it.
//
// It is deliberately small and deliberately honest about the two things a real shop does that are
// easy to forget: it charges what it charges rather than what was quoted, and it usually has no
// tracking number at the moment the order is placed.

let orders = 0;

export function fakeShop({
  name = 'Example Shop',
  catalogue = CATALOGUE,
  tracking = false,
  refuse = false,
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
      return {
        order: `EX-${String(orders).padStart(6, '0')}`,
        // What was charged. Quantity applied here rather than left to the caller, because a shop
        // that returns a unit price while the agent assumes a total is how a ledger ends up
        // reporting a third of its revenue.
        cents: it.cents * order.qty,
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
