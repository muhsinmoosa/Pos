// The GSTR-1 month picked from a report period.
import assert from "node:assert/strict";
import { test } from "node:test";
import { monthRange } from "../src/reportRange";

test("month of a date", () => {
  assert.deepEqual(monthRange("2026-02-14"), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(monthRange("2028-02-01"), { from: "2028-02-01", to: "2028-02-29" });
  assert.deepEqual(monthRange("2026-12-31"), { from: "2026-12-01", to: "2026-12-31" });
});
