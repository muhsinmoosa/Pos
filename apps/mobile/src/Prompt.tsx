import { useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Button, s } from "./ui";
import { colors, radius, space } from "./theme";

/** Small cross-platform text prompt (Alert.prompt is iOS-only). */
export function Prompt({
  visible,
  title,
  message,
  initial = "",
  keyboardType = "decimal-pad",
  onSubmit,
  onCancel,
  extra,
}: {
  visible: boolean;
  title: string;
  message?: string;
  initial?: string;
  keyboardType?: "decimal-pad" | "default" | "email-address" | "number-pad";
  onSubmit: (text: string) => void;
  onCancel: () => void;
  extra?: ReactNode;
}) {
  const [text, setText] = useState(initial);
  useEffect(() => {
    if (visible) setText(initial);
  }, [visible, initial]);
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel} supportedOrientations={["portrait", "landscape"]}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={st.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onCancel} />
        <View style={st.box}>
          <Text style={s.h2}>{title}</Text>
          {message ? <Text style={s.muted}>{message}</Text> : null}
          <TextInput
            autoFocus
            value={text}
            onChangeText={setText}
            keyboardType={keyboardType}
            selectTextOnFocus
            onSubmitEditing={() => onSubmit(text)}
            style={[s.input, { fontSize: 22 }]}
          />
          {extra}
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button title="Cancel" variant="ghost" onPress={onCancel} />
            <Button title="OK" onPress={() => onSubmit(text)} style={{ minWidth: 100 }} />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const st = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.4)", justifyContent: "center", padding: space.xl },
  box: {
    backgroundColor: colors.card,
    borderRadius: radius,
    padding: space.xl,
    gap: space.md,
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
  },
});
