import { useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, Text } from "react-native";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import type { RoomInput, RoomType } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { errorMessage, isPlanLimit, planLimitMessage, showError } from "../../../errors";
import { UpgradeNotice } from "../../../UpgradeNotice";
import { Button, Chips, Empty, Field, Loading, Muted, SwitchRow, s } from "../../../ui";
import { space } from "../../../theme";

/** Add (no id) or edit a room. Adding or re-activating a room counts against the "hotel.rooms" limit. */
export function RoomEditScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const navigation = useNavigation();
  const { store } = useStore();
  const [types, setTypes] = useState<RoomType[] | null>(null);
  const [loading, setLoading] = useState(!!id);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<RoomInput>({ roomTypeId: "", number: "", floor: "", outOfService: false, notes: "", active: true });
  const [saving, setSaving] = useState(false);
  const [limitMsg, setLimitMsg] = useState<string | null>(null);
  const set = (p: Partial<RoomInput>) => setForm((f) => ({ ...f, ...p }));

  useEffect(() => {
    navigation.setOptions({ title: id ? "Edit room" : "New room" });
    api.hotel.roomTypes(store.businessId).then(
      (t) => {
        setTypes(t);
        setForm((f) => (f.roomTypeId ? f : { ...f, roomTypeId: t.find((x) => x.active)?.id ?? "" }));
      },
      (e) => setError(errorMessage(e)),
    );
    if (id)
      api.hotel.rooms(store.id, true).then(
        (rooms) => {
          const r = rooms.find((x) => x.id === id);
          if (r) setForm({ roomTypeId: r.roomTypeId, number: r.number, floor: r.floor, outOfService: r.outOfService, notes: r.notes, active: r.active });
          else setError("Room not found.");
          setLoading(false);
        },
        (e) => {
          setError(errorMessage(e));
          setLoading(false);
        },
      );
  }, [id, store.id, store.businessId, navigation]);

  if (error) return <Empty text={error} />;
  if (loading || !types) return <Loading />;

  const save = async () => {
    setSaving(true);
    try {
      const input: RoomInput = { ...form, number: form.number.trim(), floor: form.floor?.trim(), notes: form.notes?.trim() };
      if (id) await api.hotel.updateRoom(store.id, id, input);
      else await api.hotel.createRoom(store.id, input);
      router.back();
    } catch (e) {
      if (isPlanLimit(e)) setLimitMsg(planLimitMessage(e));
      else showError(e, "Could not save the room");
    } finally {
      setSaving(false);
    }
  };

  const activeTypes = types.filter((t) => t.active || t.id === form.roomTypeId);
  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.screen}>
      <ScrollView contentContainerStyle={[s.content, { maxWidth: 560, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
        {limitMsg ? <UpgradeNotice message={limitMsg} onDismiss={() => setLimitMsg(null)} /> : null}
        <Field label="Room number" value={form.number} onChangeText={(v) => set({ number: v })} placeholder="101" autoCapitalize="characters" />
        <Field label="Floor" value={form.floor ?? ""} onChangeText={(v) => set({ floor: v })} placeholder="1" />
        <Text style={s.label}>Room type</Text>
        {activeTypes.length ? (
          <Chips
            options={activeTypes.map((t) => t.id)}
            value={form.roomTypeId}
            onChange={(v) => set({ roomTypeId: v })}
            labels={Object.fromEntries(activeTypes.map((t) => [t.id, t.name]))}
          />
        ) : (
          <Muted>No room types yet. An owner or admin adds them (with rates) on the web back office.</Muted>
        )}
        <SwitchRow label="Out of service" value={!!form.outOfService} onChange={(v) => set({ outOfService: v })} />
        <Field label="Notes" value={form.notes ?? ""} onChangeText={(v) => set({ notes: v })} multiline style={{ minHeight: 72 }} />
        {id ? <SwitchRow label="Active (off removes the room; old stays are kept)" value={form.active !== false} onChange={(v) => set({ active: v })} /> : null}
        <Button
          title={id ? "Save" : "Add room"}
          big
          onPress={save}
          loading={saving}
          disabled={!form.number.trim() || !form.roomTypeId}
          style={{ marginTop: space.md }}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
