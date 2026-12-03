# Roadmap: gaps against market POS/ERP

_Written 3 Dec 2026. Compared against Petpooja, Restroworks (Posist), Toast, Square, Lightspeed (restaurants) and
Gofrugal, Marg, Zoho POS, Shopify POS, LS Retail (shops). GST thresholds come from secondary sources: check them on
gst.gov.in before building to them._

**T** = table stakes (we lose deals without it), **C** = common, **D** = differentiator.

## What we have

* **Core:** sign-in, businesses, outlets, staff with several roles each, Free/Pro limits, one tax rate per item
  (inclusive or exclusive), daily report per module.
* **Core since this roadmap (Phase 1 and 4 core):** tax rates for any country, legal details, customers with credit,
  suppliers, shifts with X/Z, manager PINs, audit log, cross-module reports (GSTR-1, CSV), and the growth pieces
  marked below. Screens on desktop and mobile.
* **Retail:** products (one barcode, unit, cost, tax), stock per store with a movement log, offline idempotent
  sales, split payments, partial refunds. Since this roadmap: Phase 1 in retail (tax rates and codes, place of
  supply, customers and credit, approvals, round-off, credit notes, core reports) and all of Phase 2, plus the
  growth payments (points, vouchers, store credit, UPI/card intents, e-invoices, automatic bills).
* **Restaurant:** menu with recipes and food cost, ingredient stock, tables, KOT by station, kitchen display, bill
  discount, split payments, Swiggy/Zomato through UrbanPiper. Since this roadmap: Phase 1 integration (tax
  components per line, customers and credit, invoice numbers, approvals, shifts, core reports), the Phase 3 table
  below, and the growth payments (points, vouchers, UPI QR, card terminal, bill messages, e-invoices). Since then:
  refunds of paid bills as credit notes (own series, by item or amount, in the core reports and GSTR-1 cdnr), the
  central kitchen, and points on online orders whose platform phone matches a customer. Since then: chain controls
  and price zones (both modules), refunds by item on mobile, and the accountant's files shared from the phone.

## Gaps

### Phase 1: shared basics both modules need (all T)

| Feature | Notes |
|---|---|
| GST details | Business GSTIN, legal name, state; FSSAI number on food bills; HSN/SAC per product and dish; CGST/SGST or IGST stored per line by place of supply; invoice series; round-off line. |
| Customers and credit (khata) | Customer master in **core** (both modules use it), purchase history, sale on credit, due collection, statement. |
| Shifts and cash | Open/close till with float, cash in/out, X and Z reports, expected versus counted cash. |
| Staff controls | Quick PIN switch on a shared till, manager approval for voids, discounts and refunds, audit log. |
| Reports | Date ranges, all outlets together, item/category/tax/payment/staff/hourly reports, CSV export, GSTR-1 data (B2B, B2C, HSN summary). |

### Phase 2: retail (supermarkets and groceries)

| Feature | Level |
|---|---|
| Bill-level discount, hold and recall bills, exchanges | T — **built:** bill discount (amount/%) spread before tax, server-side held bills per store, exchanges with net settlement |
| Several barcodes per product, pack sizes (case of 12 → each), MRP | T — **built:** extra barcodes, packs with their own price, MRP warnings |
| Weighing-scale labels (EAN-13 with prefix 2x: PLU plus weight or price) | T — **built:** per-business label format, PLU, weight or price, decoded on the server and offline |
| Variants (size, colour) | T — **built:** parent with options, variants with attributes, variant picker at the till |
| Batches with expiry, first-expiry-first-out, near-expiry alerts | T — **built:** stock per batch, FEFO, block or warn on expired, expiry report and write-off |
| Suppliers, purchase orders, goods received (GRN), purchase returns, supplier dues | T — **built:** core suppliers; retail POs, GRNs (free qty, batches, tax, landed cost), debit notes |
| Stock counts (count sessions with scanning, variance report), transfers between stores | T — **built:** count sessions with scanning and variance at cost; transfers with discrepancies |
| Promotions: buy X get Y, slabs, combos, scheduled offers, price lists | T — **built:** server-side engine (buy X get Y, slabs, % / amount off, bundles, schedules, coupons), price lists per customer |
| Barcode and shelf-label printing | T — **built (desktop):** EAN-13 / Code 128 in code, label and shelf sizes |
| Reorder suggestions from sales | C — **built:** from sales velocity and reorder levels, to a draft PO |

### Phase 3: restaurant

| Feature | Level |
|---|---|
| Add-on groups and variants (half/full, extra cheese), combos | T — **built:** variants with recipe scale, add-on groups with min/max, combos (KOT lists the parts, their recipes use stock), sent to online menus |
| Split bill into separate checks, merge tables | T — **built:** split by items, equally or by seat (each check its own order and invoice number), merge orders |
| Service charge, packaging charge, tips | T / C — **built:** outlet service charge (taxed at a chosen rate, removable per order), packaging per dish on takeaway/delivery, tips per payment |
| Suppliers and purchases for ingredients (shared with retail purchasing) | T — **built:** purchase orders and goods received from core suppliers, cost updates, supplier ledger |
| Semi-finished recipes (gravy used by several dishes), wastage report, day-end stock count | C — **built:** prep items with batch recipes and production entries, wastage with reasons and report, counts with variance |
| Offline order taking | T — **built:** client IDs for orders, lines and KOT sends; desktop and mobile queue and replay |
| Reservations and waitlist | C — **built** |
| QR table ordering | C — **built:** per-table token, guest page served by the API, guest items wait for a waiter |
| Courses (starters first, mains later) | C — **built:** course per line, "fire course N" |
| Menu by time of day or channel | C — **built:** serving hours and channels per category and dish, used by the till, QR menu and online sync |

### Phase 4: growth

| Feature | Level |
|---|---|
| Loyalty points, coupons, gift vouchers | C — **core built:** points (expiring lots), gift vouchers, store credit; coupons are retail promotions |
| Bills and offers by WhatsApp/SMS | C — **core built:** WhatsApp Cloud API / SMS providers, templates, opt-in, message log; offers (campaigns) to customers who agreed to them (separate consent, opt-out), segments by last visit, spend, visits, birthday, points and dues, preview, a gift voucher per customer, sent in the background, each message at most once (a recipient is marked before sending; one interrupted by a restart is settled from the message log or marked failed, never resent) |
| E-invoice (IRN) and e-way bill through a GST service provider | C (required above ₹5 cr turnover) — **core built:** GSP interface + sandbox, IRN/QR per document, e-way bill; Saudi ZATCA QR |
| Tally export, then Zoho Books/QuickBooks/Xero | T (India) — **built:** Tally XML vouchers with ledger mapping, journal CSV |
| Hardware: ESC/POS thermal printing, cash drawer, live scale read, customer display | T — **built (desktop):** raw printing over the network, CUPS and the Windows spooler (winspool RAW through PowerShell, no native module; not yet tried on a Windows till), drawer kick, Web Serial scale, second-screen display |
| Owner dashboard on mobile with live sales and alerts | C — **built:** today/this week dashboard with alerts (low stock, expiry, transfers and indents, dues, cash differences, many refunds) from the core and each module (`module.Alerter`), also on the desktop home |
| Central kitchen (indents, production, transfers), chain controls | D — **built:** (restaurant) an outlet marked as a central kitchen gets indents from the others, approves quantities, makes prep items (production), dispatches (its stock goes down at cost) and the outlet receives with discrepancies (audited). Chain controls: head office (core `can_manage_chain`) decides whether outlets set dish prices and switch dishes on/off, and whether stores set store prices and run their own promotions (store-scoped promotions); price zones per module (outlet menu, online menus and retail tills price by zone before the location's own price; a dish sold by variant is zoned per variant); a per-location comparison report (`reports/outlets`). The menu was already business-wide, so a menu change reaches every outlet and every online channel |
| Card terminals (Pine Labs, Razorpay), dynamic UPI QR | T — **built:** UPI QR (cashier confirms); Pine Labs Plutus Cloud and Razorpay POS (Ezetap push-to-pay) behind `Terminal`, provider accounts sealed per business, terminals per store picked per counter. Request shapes partly unverified against the providers (see `payments/pinelabs.go`, `ezetap.go`). **Built:** provider-confirmed UPI QR behind `payments.QR` (Razorpay QR Codes API, `RAZORPAY_API_URL`; settings `upiProvider`): the provider makes a single-use QR per bill, the till polls it and finishes by itself, the cashier can't confirm it. Checked against Razorpay's docs; unverified without a Razorpay account: what `image_url` serves (we fetch it on the server and expect a picture), the shortest `close_by` (docs say 2 and 15 minutes; we use 16), how an expired code reads, closing a paid code (see `payments/razorpayqr.go`). Polled only, no webhook |

The core pieces are wired into the modules' payment flows through the helpers in [`modules.md`](modules.md#growth-helpers-what-a-module-calls-when-it-takes-money).

## Design notes

* Customers, suppliers and tax details are shared, so they belong in the **core**, not in a module: modules may only
  reference core tables (ADR 0001).
* Purchasing could be a new `purchasing` module once stock is shared; until then each module keeps its own receive
  flow against its own stock tables.
