import type { Product, ProductInput } from "@pos/api-client";

export function productToInput(p: Product): ProductInput {
  return {
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    categoryId: p.categoryId,
    unit: p.unit,
    price: p.price,
    cost: p.cost,
    taxRateBps: p.taxRateBps,
    active: p.active,
  };
}
