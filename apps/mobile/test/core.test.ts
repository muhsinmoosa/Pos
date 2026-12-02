// Pure tests of core helpers: report periods.
import assert from "node:assert/strict";
import { test } from "node:test";
import { periodRange } from "../src/reportRange";

test("report periods are local, inclusive dates", () => {
  const wed = new Date(2026, 11, 2, 15, 0); // Wednesday 2 Dec 2026
  assert.deepEqual(periodRange("today", wed), { from: "2026-12-02", to: "2026-12-02" });
  assert.deepEqual(periodRange("yesterday", wed), { from: "2026-12-01", to: "2026-12-01" });
  assert.deepEqual(periodRange("week", wed), { from: "2026-11-30", to: "2026-12-02" });
  assert.deepEqual(periodRange("month", wed), { from: "2026-12-01", to: "2026-12-02" });
  assert.deepEqual(periodRange("lastMonth", wed), { from: "2026-11-01", to: "2026-11-30" });
  const sun = new Date(2026, 11, 6);
  assert.deepEqual(periodRange("week", sun), { from: "2026-11-30", to: "2026-12-06" });
  assert.deepEqual(periodRange("lastMonth", new Date(2026, 0, 15)), { from: "2025-12-01", to: "2025-12-31" });
});
