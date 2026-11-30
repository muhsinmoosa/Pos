import { useRef } from "react";
import { Modal, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions, type BarcodeType } from "expo-camera";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, Center, H2, Muted } from "./ui";
import { space } from "./theme";

const BARCODE_TYPES: BarcodeType[] = ["ean13", "ean8", "upc_a", "upc_e", "code128", "code39", "qr"];

/**
 * Full-screen camera barcode scanner. With `continuous`, it stays open and reports each
 * code (ignoring repeats of the same code within 1.5 s) — handy at the till.
 */
export function Scanner({
  visible,
  onClose,
  onScan,
  continuous = false,
  title = "Scan barcode",
}: {
  visible: boolean;
  onClose: () => void;
  onScan: (code: string) => void;
  continuous?: boolean;
  title?: string;
}) {
  const [permission, requestPermission] = useCameraPermissions();
  const last = useRef<{ code: string; at: number }>({ code: "", at: 0 });

  const handle = ({ data }: { data: string }) => {
    const now = Date.now();
    if (data === last.current.code && now - last.current.at < 1500) return;
    last.current = { code: data, at: now };
    onScan(data);
    if (!continuous) onClose();
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <SafeAreaView style={{ flex: 1, backgroundColor: "#000" }}>
        {!permission ? null : !permission.granted ? (
          <Center>
            <H2>Camera access needed</H2>
            <Muted>Allow the camera to scan product barcodes.</Muted>
            <View style={{ height: space.lg }} />
            <Button title="Allow camera" onPress={requestPermission} />
            <View style={{ height: space.sm }} />
            <Button title="Cancel" variant="ghost" onPress={onClose} />
          </Center>
        ) : (
          <View style={{ flex: 1 }}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: BARCODE_TYPES }}
              onBarcodeScanned={visible ? handle : undefined}
            />
            <View style={st.frame} pointerEvents="none" />
            <View style={st.top}>
              <Text style={st.title}>{title}</Text>
              {continuous ? <Text style={st.sub}>Items are added as you scan</Text> : null}
            </View>
            <View style={st.bottom}>
              <Button title={continuous ? "Done" : "Cancel"} onPress={onClose} big />
            </View>
          </View>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const st = StyleSheet.create({
  frame: {
    position: "absolute",
    left: "12%",
    right: "12%",
    top: "35%",
    height: "22%",
    borderWidth: 3,
    borderColor: "rgba(255,255,255,0.85)",
    borderRadius: 12,
  },
  top: { position: "absolute", top: space.xl, left: 0, right: 0, alignItems: "center" },
  title: { color: "#fff", fontSize: 20, fontWeight: "700" },
  sub: { color: "#ddd", fontSize: 14, marginTop: 4 },
  bottom: { position: "absolute", bottom: space.xl, left: space.xl, right: space.xl },
});
