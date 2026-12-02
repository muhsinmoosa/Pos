import { Stack } from "expo-router";
import { HeaderRight } from "../../../src/HeaderRight";

export default function InventoryStack() {
  return (
    <Stack screenOptions={{ headerRight: () => <HeaderRight /> }}>
      <Stack.Screen name="index" options={{ title: "Inventory" }} />
      <Stack.Screen name="expiry" options={{ title: "Expiry" }} />
      <Stack.Screen name="counts" options={{ title: "Stock counts" }} />
      <Stack.Screen name="count" options={{ title: "Count" }} />
      <Stack.Screen name="transfers" options={{ title: "Transfers in" }} />
      <Stack.Screen name="receive" options={{ title: "Receive goods" }} />
      <Stack.Screen name="reorder" options={{ title: "Reorder" }} />
    </Stack>
  );
}
