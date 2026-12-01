import { Redirect, router } from "expo-router";
import { useSession } from "../../src/session";
import { visibleTabs } from "../../src/modules/registry";
import { useUnavailableTabs } from "../../src/modules/availability";
import { Button, Center, Muted } from "../../src/ui";

/** Landing route of the store area: go to the first tab this user sees here. */
export default function Home() {
  const { roles, enabledModules, store } = useSession();
  const unavailable = useUnavailableTabs(store?.id, enabledModules);
  const first = visibleTabs(enabledModules, roles, unavailable)[0];
  if (first) return <Redirect href={`/${first.name}`} />;
  return (
    <Center>
      <Muted>There is nothing for your role in this location. Ask a manager, or choose another location.</Muted>
      <Button title="Choose location" onPress={() => router.push("/stores")} />
    </Center>
  );
}
