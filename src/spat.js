// Reporting the sale to SPAT.
//
// There is one endpoint and it already existed. When this agent finishes an order it is in exactly
// the position an affiliate network is in: it knows the name of the click, it holds the holder's
// secret, and it is the only party that can say a sale happened. So it says it the same way a
// network would, through POST /api/sold, and SPAT does not need to know an agent was involved.
//
// Two properties of that endpoint are worth leaning on rather than rebuilding:
//
//   It is idempotent per holder. One order reference counts once, however many times it arrives —
//   SPAT answers `already: true` instead of refusing, because a network told "no" retries a thing
//   that already happened. That is why reporting is safe to retry here, which is the whole reason
//   this agent can place first and report second.
//
//   It believes nobody without the holder's secret. The secret is the holder's, set by their desk,
//   and a holder that has not set one accepts no reports at all. It belongs in the environment of
//   whoever runs this agent and must never be sent to a viewer's browser.

const REF = /^[A-Za-z0-9]{16}$/;

export class SpatError extends Error {
  constructor(code, status) {
    super(`spat refused the sale: ${code}`);
    this.code = code;
    this.status = status;
  }
}

export function makeSpat({ origin, secret, fetch: get = globalThis.fetch } = {}) {
  const at = String(origin || '').replace(/\/+$/, '');
  if (!at) throw new TypeError('spat needs an origin');
  if (!secret) throw new TypeError('spat needs the holder’s postback secret');

  return {
    origin: at,

    // The sale, as this agent saw it happen.
    //
    // `counted` is SPAT's word for whether this report is the one that landed on the ledger.
    // `already` means some earlier report got there first, which is a success and not a problem.
    async reportOrder({ ref, order, cents, currency }) {
      if (!REF.test(String(ref || ''))) throw new TypeError('a sale needs the click it came from');
      const said = await get(`${at}/api/sold`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ ref, order, cents, currency }),
      });
      // Read before the status is judged: SPAT names its refusals in the body, and a refusal with
      // no reason is the one thing an operator cannot act on.
      const body = await said.json().catch(() => ({}));
      if (!said.ok) throw new SpatError(body.error || `http_${said.status}`, said.status);
      return { counted: body.counted === true, already: body.already === true };
    },
  };
}
