import { useQuery } from "@tanstack/react-query";
import { ChainControls } from "../../components/ChainControls";
import { api } from "../../lib/api";
import { money } from "../../lib/format";
import { useSession } from "../../lib/session";

/** Settings → Restaurant chain (owners/admins): what outlets may change themselves, and price zones. */
export function RestaurantChainTab() {
  const { business } = useSession();
  const bid = business?.id ?? "";
  if (!business) return null;
  return (
    <ChainControls
      scope="restaurant"
      location="outlet"
      rules={[
        { key: "outletPrices", label: "Outlets set their own dish prices", help: "outlet managers change a dish's price at their outlet" },
        {
          key: "outletSwitch",
          label: "Outlets switch dishes on and off",
          help: "for stock-outs; off = only head office switches dishes at an outlet",
        },
      ]}
      loadPolicy={() => api.restaurant.chainPolicy(bid)}
      savePolicy={(p) => api.restaurant.saveChainPolicy(bid, p)}
      zones={async () =>
        (await api.restaurant.priceZones(bid)).map((z) => ({
          ...z,
          // A variant's row is keyed "dish:variant".
          prices: z.prices.map((p) => ({ id: p.variantId ? `${p.itemId}:${p.variantId}` : p.itemId, name: p.name, price: p.price })),
        }))
      }
      saveZone={(id, z) => {
        const body = {
          ...z,
          prices: z.prices.map((p) => {
            const [itemId, variantId] = p.id.split(":");
            return { itemId: itemId!, variantId, price: p.price };
          }),
        };
        return id ? api.restaurant.updatePriceZone(bid, id, body) : api.restaurant.createPriceZone(bid, body);
      }}
      deleteZone={(id) => api.restaurant.deletePriceZone(bid, id)}
      itemPicker={(pick) => <DishPicker bid={bid} onPick={pick} />}
    />
  );
}

function DishPicker({ bid, onPick }: { bid: string; onPick: (id: string, name: string, price: number) => void }) {
  const { currency } = useSession();
  const items = useQuery({ queryKey: ["restaurant", "items", bid], queryFn: () => api.restaurant.items(bid), enabled: !!bid });
  return (
    <select
      value=""
      onChange={(e) => {
        const it = items.data?.find((i) => i.id === e.target.value);
        if (!it) return;
        // A dish sold by variant (half/full) is priced per variant.
        if (it.variants.length) for (const v of it.variants) onPick(`${it.id}:${v.id}`, `${it.name} (${v.name})`, v.price);
        else onPick(it.id, it.name, it.price);
      }}
    >
      <option value="">Add a dish…</option>
      {items.data
        ?.filter((i) => i.active)
        .map((i) => (
          <option key={i.id} value={i.id}>
            {i.name} ({i.variants.length ? i.variants.map((v) => v.name).join(", ") : money(i.price, currency)})
          </option>
        ))}
    </select>
  );
}
