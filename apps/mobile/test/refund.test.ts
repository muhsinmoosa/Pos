// Restaurant refunds by item: refundable lines and the quantities sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chosenRefundLines, refundableLines, refundLeft } from "../src/modules/restaurant/refund";

const lines = [
  { id: "a", voided: false, quantity: 2, refundedQuantity: 0 },
  { id: "b", voided: false, quantity: 1, refundedQuantity: 1 },
  { id: "c", voided: true, quantity: 1, refundedQuantity: 0 },
  { id: "d", voided: false, quantity: 1.5, refundedQuantity: 0.5 },
];

test("only lines with portions left can be refunded", () => {
  assert.deepEqual(refundableLines(lines).map((l) => l.id), ["a", "d"]);
  assert.equal(refundLeft(lines[3]), 1);
});

test("typed quantities become refund lines", () => {
  assert.deepEqual(chosenRefundLines(lines, { a: "1", d: "", b: "1" }), { lines: [{ lineId: "a", quantity: 1 }], error: null });
  assert.deepEqual(chosenRefundLines(lines, { a: "0", d: "0,5" }).lines, [{ lineId: "d", quantity: 0.5 }]);
  assert.deepEqual(chosenRefundLines(lines, {}).lines, []);
});

test("too much or nonsense is an error", () => {
  assert.ok(chosenRefundLines(lines, { a: "3" }).error);
  assert.ok(chosenRefundLines(lines, { d: "x" }).error);
  assert.ok(chosenRefundLines(lines, { a: "-1" }).error);
});
