import { useState } from "react";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useSession } from "../src/session";
import { Button, H1, Muted, s } from "../src/ui";
import { errorMessage } from "../src/errors";
import { colors, space } from "../src/theme";
import { API_URL } from "../src/config";

export default function SignIn() {
  const { signIn } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await signIn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={[s.screen, { justifyContent: "center", padding: space.xl }]}>
      <View style={{ maxWidth: 420, width: "100%", alignSelf: "center", gap: space.lg }}>
        <H1>Point of Sale</H1>
        <Muted>Sell, scan and track stock across all your stores — from the counter or the aisle.</Muted>
        <Button title="Sign in" big onPress={go} loading={busy} />
        <Muted>You'll sign in (or create an account) in your browser and come straight back here.</Muted>
        {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
        <Text style={[s.muted, { fontSize: 12 }]}>Server: {API_URL}</Text>
      </View>
    </SafeAreaView>
  );
}
