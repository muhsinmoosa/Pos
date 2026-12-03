import { Stack } from "expo-router";
import { colors } from "../../src/theme";

/** Core screens every business has (customers, suppliers, shift, reports, audit, vouchers, business details). */
export default function CoreLayout() {
  return (
    <Stack screenOptions={{ headerStyle: { backgroundColor: colors.card }, headerTintColor: colors.text, contentStyle: { backgroundColor: colors.bg } }}>
      <Stack.Screen name="customers" options={{ title: "Customers" }} />
      <Stack.Screen name="customer" options={{ title: "Customer" }} />
      <Stack.Screen name="suppliers" options={{ title: "Suppliers" }} />
      <Stack.Screen name="shift" options={{ title: "Shift" }} />
      <Stack.Screen name="reports" options={{ title: "Reports" }} />
      <Stack.Screen name="audit" options={{ title: "Audit log" }} />
      <Stack.Screen name="vouchers" options={{ title: "Vouchers" }} />
      <Stack.Screen name="offers" options={{ title: "Offers" }} />
      <Stack.Screen name="business" options={{ title: "Tax & legal" }} />
    </Stack>
  );
}
