// Pure unit tests of the module registry: `npm test` (compiles with tsc, runs with node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { canSeeTab, findModule, hasRole, hiddenTabNames, rolesOf, visibleTabs } from "../src/modules/registry";

const names = (enabled: string[], roles: string[], unavailable?: string[]) =>
  visibleTabs(enabled, roles, unavailable ? new Set(unavailable) : undefined).map((t) => t.name);
const RETAIL = ["register", "sales", "products", "inventory", "reports"];
const RESTAURANT = ["tables", "orders", "reservations", "online", "kitchen", "stock", "restaurant-report"];
const BOTH = ["retail", "restaurant"];

test("owner/admin see every tab of enabled modules, plus settings", () => {
  assert.deepEqual(names(["retail"], ["owner"]), [...RETAIL, "settings"]);
  assert.deepEqual(names(BOTH, ["admin"]), [...RETAIL, ...RESTAURANT, "settings"]);
  assert.deepEqual(names(["restaurant"], ["owner"]), [...RESTAURANT, "settings"]);
});

test("there is no hotel module any more (hotel = restaurant)", () => {
  assert.equal(findModule("hotel"), undefined);
  assert.equal(findModule("restaurant")?.kind, "Restaurant / Hotel");
});

test("modules that are off show no tabs", () => {
  assert.deepEqual(names([], ["owner"]), ["settings"]);
  assert.deepEqual(names(["restaurant"], ["cashier"]), []);
  assert.deepEqual(names(["retail"], ["waiter", "kitchen", "biller"]), []);
});

test("manager sees all store tabs (not the business-wide catalog)", () => {
  assert.deepEqual(names(BOTH, ["manager"]), ["register", "sales", "inventory", "reports", ...RESTAURANT, "settings"]);
});

test("cashier: Register + Sales", () => {
  assert.deepEqual(names(BOTH, ["cashier"]), ["register", "sales"]);
});

test("waiter: Tables + Orders + Bookings; biller: + Online; kitchen: Kitchen only", () => {
  assert.deepEqual(names(BOTH, ["waiter"]), ["tables", "orders", "reservations"]);
  assert.deepEqual(names(BOTH, ["biller"]), ["tables", "orders", "reservations", "online"]);
  assert.deepEqual(names(BOTH, ["kitchen"]), ["kitchen"]);
});

test("roles are a union", () => {
  assert.deepEqual(names(BOTH, ["waiter", "cashier"]), ["register", "sales", "tables", "orders", "reservations"]);
  assert.deepEqual(names(BOTH, ["kitchen", "cashier"]), ["register", "sales", "kitchen"]);
  assert.deepEqual(names(["restaurant"], ["waiter", "kitchen"]), ["tables", "orders", "reservations", "kitchen"]);
});

test("tabs the server doesn't offer are hidden (online ordering off)", () => {
  assert.deepEqual(names(BOTH, ["biller"], ["online"]), ["tables", "orders", "reservations"]);
  assert.deepEqual(names(["restaurant"], ["owner"], ["online"]), ["tables", "orders", "reservations", "kitchen", "stock", "restaurant-report", "settings"]);
  assert.ok(hiddenTabNames(["restaurant"], ["owner"], new Set(["online"])).has("online"));
});

test("hidden tabs are everything not visible", () => {
  const hidden = hiddenTabNames(["restaurant"], ["kitchen"]);
  assert.ok(hidden.has("register") && hidden.has("tables") && hidden.has("settings"));
  assert.ok(!hidden.has("kitchen"));
});

test("tab names are unique across modules", () => {
  const all = [...RETAIL, ...RESTAURANT, "settings"];
  assert.equal(new Set(all).size, all.length);
});

test("rolesOf merges the business role with store roles", () => {
  assert.deepEqual(rolesOf({ roles: ["cashier", "waiter"] }, { role: undefined }), ["cashier", "waiter"]);
  assert.deepEqual(rolesOf({ roles: [] }, { role: "owner" }), ["owner"]);
  assert.deepEqual(rolesOf(null, null), []);
  // A /me cached by an older app version has no `roles`.
  assert.deepEqual(rolesOf({} as { roles?: string[] }, null), []);
});

test("hasRole: business admins pass every check", () => {
  assert.ok(hasRole(["admin"], "manager"));
  assert.ok(hasRole(["cashier", "manager"], "manager"));
  assert.ok(!hasRole(["cashier"], "manager"));
  assert.ok(hasRole(["biller"], "biller", "manager"));
  assert.ok(!hasRole(["waiter"], "biller", "manager"));
  assert.ok(canSeeTab({ name: "x", title: "X", icon: "x", roles: [] }, ["owner"]));
});
