// Pure unit tests of the module registry: `npm test` (compiles with tsc, runs with node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { canSeeTab, hasRole, hiddenTabNames, rolesOf, visibleTabs } from "../src/modules/registry";

const names = (enabled: string[], roles: string[]) => visibleTabs(enabled, roles).map((t) => t.name);
const RETAIL = ["register", "sales", "products", "inventory", "reports"];
const HOTEL = ["frontdesk", "housekeeping", "hotel"];

test("owner/admin see every tab of enabled modules, plus settings", () => {
  assert.deepEqual(names(["retail"], ["owner"]), [...RETAIL, "settings"]);
  assert.deepEqual(names(["retail", "hotel"], ["admin"]), [...RETAIL, ...HOTEL, "settings"]);
  assert.deepEqual(names(["hotel"], ["owner"]), [...HOTEL, "settings"]);
});

test("modules that are off show no tabs", () => {
  assert.deepEqual(names([], ["owner"]), ["settings"]);
  assert.deepEqual(names(["hotel"], ["cashier"]), []);
});

test("manager sees all store tabs (not the business-wide catalog)", () => {
  assert.deepEqual(names(["retail", "hotel"], ["manager"]), ["register", "sales", "inventory", "reports", ...HOTEL, "settings"]);
});

test("cashier: Register + Sales", () => {
  assert.deepEqual(names(["retail", "hotel"], ["cashier"]), ["register", "sales"]);
});

test("receptionist: Front desk + Housekeeping; housekeeper: Housekeeping only", () => {
  assert.deepEqual(names(["retail", "hotel"], ["receptionist"]), ["frontdesk", "housekeeping"]);
  assert.deepEqual(names(["retail", "hotel"], ["housekeeper"]), ["housekeeping"]);
});

test("roles are a union", () => {
  assert.deepEqual(names(["retail", "hotel"], ["housekeeper", "cashier"]), ["register", "sales", "housekeeping"]);
});

test("hidden tabs are everything not visible", () => {
  const hidden = hiddenTabNames(["hotel"], ["housekeeper"]);
  assert.ok(hidden.has("register") && hidden.has("frontdesk") && hidden.has("settings"));
  assert.ok(!hidden.has("housekeeping"));
});

test("rolesOf merges the business role with store roles", () => {
  assert.deepEqual(rolesOf({ roles: ["cashier", "receptionist"] }, { role: undefined }), ["cashier", "receptionist"]);
  assert.deepEqual(rolesOf({ roles: [] }, { role: "owner" }), ["owner"]);
  assert.deepEqual(rolesOf(null, null), []);
  // A /me cached by an older app version has no `roles`.
  assert.deepEqual(rolesOf({} as { roles?: string[] }, null), []);
});

test("hasRole: business admins pass every check", () => {
  assert.ok(hasRole(["admin"], "manager"));
  assert.ok(hasRole(["cashier", "manager"], "manager"));
  assert.ok(!hasRole(["cashier"], "manager"));
  assert.ok(canSeeTab({ name: "x", title: "X", icon: "x", roles: [] }, ["owner"]));
});
