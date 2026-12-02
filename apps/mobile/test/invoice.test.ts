// Pure unit tests of the invoice/receipt/credit-note builder: `npm test` (compiles with tsc, runs with node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Refund, Sale, SaleLine, SellerInfo } from "@pos/api-client";
import { docFromRefund, docFromSale, docTitle, invoiceHtml, invoiceText, lineDiscounts, sellerFrom, type InvoiceFormat } from "../src/modules/retail/invoice";

// Plain formatting so the test doesn't depend on the machine's locale.
const f: InvoiceFormat = {
  money: (n) => (n / 100).toFixed(2),
  qty: (q, unit) => (unit && unit !== "each" ? `${q} ${unit}` : String(q)),
  dateTime: (iso) => iso.slice(0, 16).replace("T", " "),
};

const seller: SellerInfo = {
  name: "Corner Mart",
  legalName: "Corner Mart Traders LLP",
  taxId: "32ABCDE1234F1Z5",
  taxIdLabel: "GSTIN",
  region: "32",
  address: "MG Road, Kochi",
  foodLicence: "11223344556677",
  storeName: "Main",
  storeCode: "MAIN",
  currency: "INR",
  pricesIncludeTax: true,
};

const line = (over: Partial<SaleLine>): SaleLine => ({
  id: "l1",
  productId: "p1",
  name: "Rice 5 kg",
  sku: "",
  barcode: "",
  unit: "each",
  attributes: {},
  quantity: 2,
  unitPrice: 50000,
  pack: null,
  mrp: null,
  gross: 100000,
  promoDiscount: 0,
  promotions: [],
  discount: 0,
  billDiscount: 0,
  taxRateBps: 500,
  taxRateId: "t5",
  taxRateName: "GST 5%",
  taxCode: "1006",
  taxable: 95238,
  tax: 4762,
  components: [],
  total: 100000,
  refundedQuantity: 0,
  ...over,
});

const sale = (over: Partial<Sale> = {}): Sale => ({
  id: "s1",
  storeId: "st1",
  number: 12,
  receiptNo: "MAIN-000012",
  status: "completed",
  occurredAt: "2026-12-01T10:30:00Z",
  createdAt: "2026-12-01T10:30:00Z",
  cashierId: "u1",
  cashierName: "Asha",
  customerId: "c1",
  customerName: "Hotel Lakeview",
  customerPhone: "",
  customerTaxId: "32ZZZZZ9999Z1Z9",
  placeOfSupply: "32",
  interRegion: false,
  seller,
  note: "",
  lines: [
    line({ promotions: [{ id: "pr1", name: "Buy 2 save", amount: 2000 }], promoDiscount: 2000, total: 98000 }),
    line({
      id: "l2",
      productId: "p2",
      name: "Soap",
      quantity: 12,
      unitPrice: 4000,
      pack: { label: "Case of 12", size: 12, count: 1, price: 45000 },
      mrp: 4500,
      attributes: { Scent: "Lime" },
      discount: 1000,
      total: 44000,
      taxCode: "3401",
      taxRateName: "GST 18%",
    }),
  ],
  subtotal: 145000,
  promoDiscount: 2000,
  billDiscount: 1000,
  discount: 4000,
  tax: 8000,
  taxSummary: [
    { name: "CGST", rateBps: 250, amount: 2300 },
    { name: "SGST", rateBps: 250, amount: 2300 },
    { name: "CGST", rateBps: 900, amount: 1700 },
    { name: "SGST", rateBps: 900, amount: 1700 },
  ],
  roundOff: -40,
  total: 140960,
  paid: 150000,
  change: 9040,
  payments: [{ method: "cash", amount: 150000, reference: "" }],
  couponCodes: ["DIWALI"],
  approvedBy: null,
  exchangeOf: null,
  refunded: 0,
  refunds: [],
  ...over,
});

const fallback = sellerFrom(null, { name: "Fallback", code: "F", address: "", taxId: "", region: "", foodLicence: "" });

test("a seller with a tax ID prints a tax invoice with every invoice field", () => {
  const d = docFromSale(sale(), fallback, "Thank you");
  assert.equal(docTitle(d), "Tax invoice");
  const t = invoiceText(d, f);
  for (const want of [
    "Corner Mart (Corner Mart Traders LLP)",
    "MG Road, Kochi",
    "GSTIN: 32ABCDE1234F1Z5",
    "Food licence: 11223344556677",
    "Tax invoice MAIN-000012",
    "Bill to: Hotel Lakeview",
    "GSTIN: 32ZZZZZ9999Z1Z9",
    "Place of supply: 32",
    "Code 1006 · GST 5%",
    "Buy 2 save -20.00",
    "1 x Case of 12 @ 450.00",
    "Scent: Lime",
    "MRP 45.00",
    "Discount -10.00",
    "Promotions",
    "Line discounts",
    "Bill discount",
    "CGST 2.5% (incl.)",
    "SGST 9% (incl.)",
    "Round-off",
    "-0.40",
    "1409.60",
    "Cash",
    "Change",
    "Coupons: DIWALI",
    "Thank you",
  ]) {
    assert.ok(t.includes(want), `missing ${JSON.stringify(want)} in\n${t}`);
  }
  assert.equal(lineDiscounts(d), 1000);
});

test("no tax ID: a plain receipt, no tax ID or place of supply lines", () => {
  const d = docFromSale(sale({ seller: { ...seller, taxId: "" }, customerTaxId: "", customerName: "" }), fallback);
  assert.equal(docTitle(d), "Receipt");
  const t = invoiceText(d, f);
  assert.ok(t.includes("Receipt MAIN-000012"));
  assert.ok(!t.includes("GSTIN"));
  assert.ok(!t.includes("Place of supply"));
});

test("labels come from the data (no country hard-coded)", () => {
  const vat = { ...seller, taxIdLabel: "VAT No", taxId: "GB123456789", foodLicence: "" };
  const base = sale();
  const d = docFromSale(
    sale({
      seller: vat,
      customerTaxId: "",
      lines: base.lines.map((l) => ({ ...l, taxRateName: "VAT 20%" })),
      taxSummary: [{ name: "VAT", rateBps: 2000, amount: 8000 }],
    }),
    fallback,
  );
  const t = invoiceText(d, f);
  assert.ok(t.includes("VAT No: GB123456789"));
  assert.ok(t.includes("VAT 20% (incl.)"));
  assert.ok(!t.includes("GST"));
  assert.ok(!t.includes("Food licence"));
});

test("old sales without a snapshot use the business/store details", () => {
  const d = docFromSale(sale({ seller: null }), fallback);
  assert.equal(d.seller.name, "Fallback");
  assert.equal(docTitle(d), "Receipt");
});

test("a refund prints a credit note against the invoice", () => {
  const refund: Refund = {
    id: "r1",
    saleId: "s1",
    number: 4,
    creditNoteNo: "MAIN-R000004",
    amount: 49000,
    taxable: 46667,
    tax: 2333,
    roundOff: 0,
    credited: 0,
    method: "account",
    reason: "Damaged",
    lines: [{ lineId: "l1", quantity: 1, taxable: 46667, tax: 2333, amount: 49000 }],
    userId: "u1",
    approvedBy: "u2",
    createdAt: "2026-12-02T09:00:00Z",
  };
  const d = docFromRefund(sale(), refund, fallback);
  assert.equal(docTitle(d), "Credit note");
  const t = invoiceText(d, f);
  for (const want of ["Credit note MAIN-R000004", "Against invoice MAIN-000012", "Reason: Damaged", "Rice 5 kg", "Taxable value", "466.67", "CREDIT TOTAL", "On account"]) {
    assert.ok(t.includes(want), `missing ${JSON.stringify(want)} in\n${t}`);
  }
});

test("exchange credit and HTML escaping", () => {
  const d = docFromSale(
    sale({
      seller: { ...seller, name: "A&B <Stores>" },
      payments: [
        { method: "exchange", amount: 100000, reference: "" },
        { method: "upi", amount: 40960, reference: "UTR1" },
      ],
      change: 0,
    }),
    fallback,
  );
  assert.ok(invoiceText(d, f).includes("Exchange credit"));
  const h = invoiceHtml(d, f);
  assert.ok(h.includes("A&amp;B &lt;Stores&gt;"));
  assert.ok(h.includes("Tax invoice MAIN-000012"));
  assert.ok(h.includes("UPI (UTR1)"));
});
