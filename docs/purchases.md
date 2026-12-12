# One simulated checkout

Run `bun test test/purchases.test.ts`. The test starts a temporary manager, pairs two fake phones and uses
an in-memory shop with invented data. The [pilot](../packages/manager/src/purchases.ts) has no public operation,
live merchant, browser or payment credentials. It never runs in the deployed manager.

1. The caller supplies a stable operation id, app and account. The shop returns a one-time USD quote with a
   short expiry. The pilot validates integer cents, quantity, taxes, shipping and total. It signs over the exact
   quote, including seller, item, variant, masked destination and funding references, via the manager's phone
   approval flow. The content shown to the owner comes from the same snapshot.
2. A signed decision permits one attempt. The pilot verifies the statement and the paired phone key, reads a
   fresh quote and stops if any field changed. A denial, abort, revoked permission, expired quote or removed
   key prevents submission. No reusable card or browser access is issued.
3. Each SQLite journal represents one fixed spending limit. A transaction counts confirmed and outstanding
   orders against the same budget and records the operation as submitting before calling the shop. The shop
   must enforce the quote and deduplicate the operation id. A local transaction cannot guarantee either
   property on a remote site.
4. Only a matching merchant receipt confirms success. A missing or mismatched receipt keeps the budget held.
   On restart, call `recover()` before accepting work. It stops interrupted approvals and looks up outstanding
   submissions by operation id. It never resubmits. Unknown orders require reconciliation, even after a restart.
5. Chat shows the current execution state under the original approval. `approvals.answers` recovers missed
   progress for known requests. A signature by itself never stands in for a merchant receipt.

This is a single-runner test fixture. A live integration would also need a merchant that can enforce the
quoted terms, durable identity and permission checks, recovery when the entire chat request was missed,
and an explicit policy for unresolved orders. A screenshot comparison cannot provide those guarantees.
