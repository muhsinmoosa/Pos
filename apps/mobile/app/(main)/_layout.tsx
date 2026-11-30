import { Text, type ColorValue } from "react-native";
import { Tabs } from "expo-router";
import { useSession } from "../../src/session";
import { can } from "../../src/roles";
import { HeaderRight } from "../../src/HeaderRight";
import { colors } from "../../src/theme";

const icon = (glyph: string) =>
  function TabIcon({ color }: { color: ColorValue }) {
    return <Text style={{ color, fontSize: 20, lineHeight: 24 }}>{glyph}</Text>;
  };

export default function MainTabs() {
  const { role, store } = useSession();
  // While signing out / switching away, the guard unmounts us; render nothing meanwhile.
  if (!store) return null;
  return (
    <Tabs
      screenOptions={{
        headerRight: () => <HeaderRight />,
        tabBarActiveTintColor: colors.primary,
        tabBarLabelStyle: { fontSize: 12, fontWeight: "600" },
        tabBarStyle: { minHeight: 60 },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Register", tabBarIcon: icon("⊞") }} />
      <Tabs.Screen name="sales" options={{ title: "Sales", headerShown: false, tabBarIcon: icon("≡") }} />
      <Tabs.Protected guard={can.products(role)}>
        <Tabs.Screen name="products" options={{ title: "Products", headerShown: false, tabBarIcon: icon("▤") }} />
      </Tabs.Protected>
      <Tabs.Protected guard={can.inventory(role)}>
        <Tabs.Screen name="inventory" options={{ title: "Inventory", tabBarIcon: icon("▦") }} />
      </Tabs.Protected>
      <Tabs.Protected guard={can.reports(role)}>
        <Tabs.Screen name="reports" options={{ title: "Reports", tabBarIcon: icon("◔") }} />
      </Tabs.Protected>
      <Tabs.Protected guard={can.settings(role)}>
        <Tabs.Screen name="settings" options={{ title: "Settings", tabBarIcon: icon("⚙") }} />
      </Tabs.Protected>
    </Tabs>
  );
}
