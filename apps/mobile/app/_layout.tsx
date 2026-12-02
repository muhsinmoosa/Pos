import { useEffect } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { SessionProvider, useSession } from "../src/session";
import { ApprovalProvider } from "../src/approval";
import { startModuleServices } from "../src/modules/services";
import { loadModuleInfo } from "../src/moduleInfo";
import { Loading } from "../src/ui";
import { colors } from "../src/theme";

function RootStack() {
  const { status, me, store } = useSession();
  useEffect(() => {
    if (status !== "ready") return;
    startModuleServices();
    loadModuleInfo().catch(() => {});
  }, [status]);
  if (status === "loading") return <Loading />;

  const ready = status === "ready" && !!me;
  const hasStores = !!me && me.stores.length > 0;
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        contentStyle: { backgroundColor: colors.bg },
      }}
    >
      <Stack.Protected guard={!ready}>
        <Stack.Screen name="sign-in" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={ready && !hasStores}>
        <Stack.Screen name="onboarding" options={{ title: "Set up your business" }} />
      </Stack.Protected>
      <Stack.Protected guard={ready && hasStores && !!store}>
        <Stack.Screen name="(main)" options={{ headerShown: false }} />
        <Stack.Screen name="receipt" options={{ title: "Receipt", presentation: "modal" }} />
        <Stack.Screen name="restaurant-order/[id]" options={{ title: "Order" }} />
        <Stack.Screen name="core" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={ready && hasStores}>
        <Stack.Screen name="stores" options={{ title: "Choose store" }} />
        <Stack.Screen name="plans" options={{ title: "Plans", presentation: "modal" }} />
      </Stack.Protected>
    </Stack>
  );
}

export default function RootLayout() {
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      <SessionProvider>
        <ApprovalProvider>
          <RootStack />
        </ApprovalProvider>
      </SessionProvider>
    </SafeAreaProvider>
  );
}
