import { Text, type ColorValue } from "react-native";
import { Tabs } from "expo-router";
import { useSession } from "../../src/session";
import { allTabs, visibleTabs } from "../../src/modules/registry";
import { useUnavailableTabs } from "../../src/modules/availability";
import { HeaderRight } from "../../src/HeaderRight";
import { colors } from "../../src/theme";
import { hasRole } from "../../src/roles";

const icon = (glyph: string) =>
  function TabIcon({ color }: { color: ColorValue }) {
    return <Text style={{ color, fontSize: 20, lineHeight: 24 }}>{glyph}</Text>;
  };

/**
 * Tabs come from the module registry (src/modules/registry.ts): every module's tab routes are declared, and the
 * ones not on for this business, not allowed for the user's roles or not offered by the server get `href: null` (hidden).
 */
export default function MainTabs() {
  const { roles, store, enabledModules } = useSession();
  // Tabs this server doesn't offer (e.g. online ordering off).
  const unavailable = useUnavailableTabs(store?.id, enabledModules);
  // While signing out / switching away, the guard unmounts us; render nothing meanwhile.
  if (!store) return null;
  const shown = new Set(visibleTabs(enabledModules, roles, unavailable).map((t) => t.name));
  const many = shown.size + (hasRole(roles, "manager") ? 1 : 0) > 5;
  return (
    <Tabs
      backBehavior="history"
      screenOptions={{
        headerRight: () => <HeaderRight />,
        tabBarActiveTintColor: colors.primary,
        tabBarLabelStyle: { fontSize: many ? 10 : 12, fontWeight: "600" },
        tabBarStyle: { minHeight: 60 },
      }}
    >
      {/* Sends the user to their first tab. */}
      <Tabs.Screen name="index" options={{ href: null, headerShown: false }} />
      {/* Core: the owner dashboard (managers and owners), first in the tab bar. */}
      <Tabs.Screen name="dashboard" options={{ title: "Today", tabBarIcon: icon("◷"), href: hasRole(roles, "manager") ? undefined : null }} />
      {allTabs().map(({ tab }) => (
        <Tabs.Screen
          key={tab.name}
          name={tab.name}
          options={{
            title: tab.title,
            headerShown: !tab.ownHeader,
            tabBarIcon: icon(tab.icon),
            href: shown.has(tab.name) ? undefined : null,
          }}
        />
      ))}
    </Tabs>
  );
}
