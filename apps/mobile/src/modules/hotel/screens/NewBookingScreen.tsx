import { useEffect, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import type { BookingSource, Guest, ReservationInput, TypeAvailability } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatMoney, parseMoney, toMoneyInput } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Card, Chips, Field, H2, Muted, Row, s } from "../../../ui";
import { colors, radius, space } from "../../../theme";
import { formatDay, isConflict, isDate, nightsBetween, propertyToday, shiftDate } from "../util";

const SOURCES: readonly BookingSource[] = ["walk_in", "phone", "email", "website", "ota", "other"];
const sourceLabel: Record<BookingSource, string> = {
  walk_in: "Walk-in",
  phone: "Phone",
  email: "Email",
  website: "Website",
  ota: "OTA",
  other: "Other",
};

/** New reservation: dates → free rooms per type → guest → guests and rate. */
export function NewBookingScreen() {
  const { store, currency } = useStore();
  const today = propertyToday(store.timezone);
  const [arrival, setArrival] = useState(today);
  const [departure, setDeparture] = useState(shiftDate(today, 1));
  const [avail, setAvail] = useState<TypeAvailability[] | null>(null);
  const [availError, setAvailError] = useState<string | null>(null);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [rate, setRate] = useState("");

  const [guestQ, setGuestQ] = useState("");
  const [guests, setGuests] = useState<Guest[]>([]);
  const [guest, setGuest] = useState<Guest | null>(null);
  const [newGuest, setNewGuest] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");

  const [adults, setAdults] = useState(1);
  const [children, setChildren] = useState(0);
  const [source, setSource] = useState<BookingSource>("walk_in");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);

  const nights = nightsBetween(arrival, departure);
  const datesOk = isDate(arrival) && isDate(departure) && nights > 0 && arrival >= today;

  const loadAvailability = () => {
    if (!datesOk) {
      setAvail(null);
      return;
    }
    setAvailError(null);
    api.hotel.availability(store.id, arrival, departure).then(setAvail, (e) => {
      setAvail(null);
      setAvailError(errorMessage(e));
    });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(loadAvailability, [store.id, arrival, departure, datesOk]);

  // Guest search (debounced).
  useEffect(() => {
    const q = guestQ.trim();
    if (q.length < 2) {
      setGuests([]);
      return;
    }
    const t = setTimeout(() => api.hotel.guests(store.id, q).then(setGuests, () => setGuests([])), 300);
    return () => clearTimeout(t);
  }, [guestQ, store.id]);

  const selected = avail?.find((a) => a.roomType.id === typeId) ?? null;
  const pickType = (a: TypeAvailability) => {
    setTypeId(a.roomType.id);
    setRate(toMoneyInput(a.roomType.baseRate, currency));
    setAdults((n) => Math.min(Math.max(n, 1), a.roomType.maxAdults || n));
    setChildren((n) => Math.min(n, a.roomType.maxChildren));
  };

  const rateMinor = parseMoney(rate, currency);
  const guestOk = newGuest ? name.trim().length > 0 : !!guest;
  const valid = datesOk && !!selected && selected.free > 0 && guestOk && Number.isFinite(rateMinor) && rateMinor >= 0;

  const changeArrival = (d: string) => {
    setArrival(d);
    if (isDate(d) && departure <= d) setDeparture(shiftDate(d, 1));
  };

  const submit = async () => {
    if (!selected) return;
    setBusy(true);
    const input: ReservationInput = {
      roomTypeId: selected.roomType.id,
      arrival,
      departure,
      adults,
      children,
      rate: rateMinor,
      source,
      notes: notes.trim() || undefined,
      ...(newGuest ? { guest: { name: name.trim(), phone: phone.trim() || undefined } } : { guestId: guest!.id }),
    };
    try {
      const r = await api.hotel.createReservation(store.id, input);
      router.replace({ pathname: "/frontdesk/[id]", params: { id: r.id } });
    } catch (e) {
      if (isConflict(e)) {
        Alert.alert("No room free", `No ${selected.roomType.name} room is free for every night of this stay. Pick another type or dates.`);
        loadAvailability();
      } else showError(e, "Could not book");
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={s.screen}>
      <ScrollView contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]} keyboardShouldPersistTaps="handled">
        <Card style={{ gap: space.sm }}>
          <H2>Dates</H2>
          <DateRow label="Arrival" value={arrival} onChange={changeArrival} min={today} />
          <DateRow label="Departure" value={departure} onChange={setDeparture} min={shiftDate(arrival, 1)} />
          <Muted>
            {datesOk
              ? `${nights} night${nights === 1 ? "" : "s"}: ${formatDay(arrival)} → ${formatDay(departure)}`
              : arrival < today
                ? "Arrival can't be in the past."
                : "Departure must be after arrival (dates as YYYY-MM-DD)."}
          </Muted>
        </Card>

        <Card style={{ gap: space.sm }}>
          <H2>Room type</H2>
          {availError ? <Text style={{ color: colors.danger }}>{availError}</Text> : null}
          {datesOk && !avail && !availError ? <Muted>Checking availability…</Muted> : null}
          {avail?.length === 0 ? <Muted>No room types yet. Add them on the web back office.</Muted> : null}
          {avail?.map((a) => {
            const on = a.roomType.id === typeId;
            const none = a.free <= 0;
            return (
              <Pressable
                key={a.roomType.id}
                disabled={none}
                onPress={() => pickType(a)}
                style={{
                  borderWidth: 2,
                  borderColor: on ? colors.primary : colors.border,
                  backgroundColor: on ? colors.chip : colors.card,
                  borderRadius: radius,
                  padding: space.md,
                  opacity: none ? 0.5 : 1,
                }}
              >
                <Row style={{ justifyContent: "space-between" }}>
                  <View style={{ flex: 1 }}>
                    <Text style={s.h2}>{a.roomType.name}</Text>
                    <Muted>
                      {formatMoney(a.roomType.baseRate, currency)} / night · up to {a.roomType.maxAdults} adults
                    </Muted>
                  </View>
                  <Badge text={none ? "Full" : `${a.free} of ${a.rooms} free`} tone={none ? "danger" : a.free <= 2 ? "warning" : "success"} />
                </Row>
              </Pressable>
            );
          })}
        </Card>

        <Card style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <H2>Guest</H2>
            <Button
              title={newGuest ? "Find existing" : "+ New guest"}
              variant="ghost"
              onPress={() => {
                setNewGuest(!newGuest);
                setGuest(null);
              }}
            />
          </Row>
          {newGuest ? (
            <>
              <Field label="Name" value={name} onChangeText={setName} placeholder="Full name" autoFocus />
              <Field label="Phone" value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="+91 …" />
            </>
          ) : guest ? (
            <Row style={{ justifyContent: "space-between" }}>
              <View style={{ flex: 1 }}>
                <Text style={s.body}>{guest.name}</Text>
                <Muted>{[guest.phone, guest.email].filter(Boolean).join(" · ")}</Muted>
              </View>
              <Button title="Change" variant="ghost" onPress={() => setGuest(null)} />
            </Row>
          ) : (
            <>
              <Field label="Search by name, phone or email" value={guestQ} onChangeText={setGuestQ} autoCapitalize="none" />
              {guests.map((g) => (
                <Pressable key={g.id} style={[s.listItem, { minHeight: 48, paddingHorizontal: 0 }]} onPress={() => setGuest(g)}>
                  <Text style={s.body}>{g.name}</Text>
                  <Muted>{[g.phone, g.email].filter(Boolean).join(" · ")}</Muted>
                </Pressable>
              ))}
              {guestQ.trim().length >= 2 && guests.length === 0 ? (
                <Button
                  title={`New guest "${guestQ.trim()}"`}
                  variant="secondary"
                  onPress={() => {
                    setNewGuest(true);
                    if (/^[+\d\s-]+$/.test(guestQ.trim())) setPhone(guestQ.trim());
                    else setName(guestQ.trim());
                  }}
                />
              ) : null}
            </>
          )}
        </Card>

        <Card style={{ gap: space.sm }}>
          <H2>Details</H2>
          <Stepper label="Adults" value={adults} min={1} max={selected?.roomType.maxAdults || 10} onChange={setAdults} />
          <Stepper label="Children" value={children} min={0} max={selected ? selected.roomType.maxChildren : 10} onChange={setChildren} />
          <Field
            label={`Rate per night (${currency})`}
            value={rate}
            onChangeText={setRate}
            keyboardType="decimal-pad"
            hint={selected ? `Base rate ${formatMoney(selected.roomType.baseRate, currency)}` : "Pick a room type first"}
          />
          <Text style={s.label}>Source</Text>
          <Chips options={SOURCES} value={source} onChange={setSource} labels={sourceLabel} />
          <Field label="Notes" value={notes} onChangeText={setNotes} multiline placeholder="Late arrival, extra bed…" style={{ minHeight: 72 }} />
        </Card>

        <Button
          title={valid && nights ? `Book · ${formatMoney(rateMinor * nights, currency)} for ${nights} night${nights === 1 ? "" : "s"}` : "Book"}
          big
          onPress={submit}
          loading={busy}
          disabled={!valid}
          style={{ marginBottom: space.xl }}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function DateRow({ label, value, onChange, min }: { label: string; value: string; onChange: (d: string) => void; min: string }) {
  const step = (days: number) => {
    if (!isDate(value)) return onChange(min);
    const next = shiftDate(value, days);
    onChange(next < min ? min : next);
  };
  return (
    <Row style={{ alignItems: "flex-end" }}>
      <View style={{ flex: 1 }}>
        <Field label={`${label}${isDate(value) ? ` · ${formatDay(value)}` : ""}`} value={value} onChangeText={onChange} autoCapitalize="none" placeholder="YYYY-MM-DD" />
      </View>
      <Button title="‹" variant="secondary" onPress={() => step(-1)} disabled={isDate(value) && value <= min} style={{ marginBottom: space.md, minWidth: 48 }} />
      <Button title="›" variant="secondary" onPress={() => step(1)} style={{ marginBottom: space.md, minWidth: 48 }} />
    </Row>
  );
}

function Stepper({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <Row style={{ justifyContent: "space-between", minHeight: 48 }}>
      <Text style={s.body}>{label}</Text>
      <Row>
        <Button title="−" variant="secondary" onPress={() => onChange(Math.max(min, value - 1))} disabled={value <= min} style={{ minWidth: 48 }} />
        <Text style={[s.h2, { minWidth: 32, textAlign: "center" }]}>{value}</Text>
        <Button title="+" variant="secondary" onPress={() => onChange(Math.min(max, value + 1))} disabled={value >= max} style={{ minWidth: 48 }} />
      </Row>
    </Row>
  );
}
