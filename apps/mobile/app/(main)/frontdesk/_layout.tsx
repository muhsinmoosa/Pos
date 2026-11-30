import { Stack } from "expo-router";
import { HeaderRight } from "../../../src/HeaderRight";

export default function FrontDeskStack() {
  return (
    <Stack screenOptions={{ headerRight: () => <HeaderRight /> }}>
      <Stack.Screen name="index" options={{ title: "Front desk" }} />
      <Stack.Screen name="[id]" options={{ title: "Reservation" }} />
      <Stack.Screen name="new" options={{ title: "New booking" }} />
    </Stack>
  );
}
