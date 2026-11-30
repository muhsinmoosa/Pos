import { Stack } from "expo-router";
import { HeaderRight } from "../../../src/HeaderRight";

export default function HotelStack() {
  return (
    <Stack screenOptions={{ headerRight: () => <HeaderRight /> }}>
      <Stack.Screen name="index" options={{ title: "Hotel" }} />
      <Stack.Screen name="rooms" options={{ title: "Rooms" }} />
      <Stack.Screen name="room" options={{ title: "Room" }} />
      <Stack.Screen name="room-types" options={{ title: "Room types" }} />
    </Stack>
  );
}
