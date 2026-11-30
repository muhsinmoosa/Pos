import { Stack } from "expo-router";
import { HeaderRight } from "../../../src/HeaderRight";

export default function ProductsStack() {
  return (
    <Stack screenOptions={{ headerRight: () => <HeaderRight /> }}>
      <Stack.Screen name="index" options={{ title: "Products" }} />
      <Stack.Screen name="edit" options={{ title: "Product" }} />
    </Stack>
  );
}
