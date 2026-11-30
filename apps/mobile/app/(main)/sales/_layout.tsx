import { Stack } from "expo-router";
import { HeaderRight } from "../../../src/HeaderRight";

export default function SalesStack() {
  return (
    <Stack screenOptions={{ headerRight: () => <HeaderRight /> }}>
      <Stack.Screen name="index" options={{ title: "Sales" }} />
      <Stack.Screen name="[id]" options={{ title: "Sale" }} />
    </Stack>
  );
}
