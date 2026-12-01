// Full-screen order (phones; opened from Tables / Orders): app/restaurant-order/[id].tsx.
import { useState } from "react";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { HeaderRight } from "../../../HeaderRight";
import { OrderView } from "../OrderView";
import { orderTitle } from "../util";

export function OrderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [title, setTitle] = useState("Order");
  return (
    <>
      <Stack.Screen options={{ title, headerRight: () => <HeaderRight /> }} />
      <OrderView
        orderId={String(id)}
        onChanged={(o) => setTitle(orderTitle(o))}
        onClosed={() => (router.canGoBack() ? router.back() : router.replace("/tables"))}
      />
    </>
  );
}
