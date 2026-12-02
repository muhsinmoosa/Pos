import type { Product, ProductInput } from "@pos/api-client";

/** Every editable field (barcodes replace the product's extra barcodes, so they must be sent back). */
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
    taxRateId: p.taxRateId,
    taxCode: p.taxCode,
    mrp: p.mrp,
    plu: p.plu,
    trackBatches: p.trackBatches,
    parentId: p.parentId,
    variantOptions: p.variantOptions,
    attributes: p.attributes,
    barcodes: p.barcodes.map((b) => ({ barcode: b.barcode, label: b.label, packSize: b.packSize, price: b.price })),
    active: p.active,
  };
}
