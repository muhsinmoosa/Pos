import { useCallback, useEffect, useState, type ReactElement } from "react";
import { Alert, Linking, RefreshControl, ScrollView, Text, View } from "react-native";
import { useLocalSearchParams, useNavigation } from "expo-router";
import type { FolioEntry, FolioInput, Reservation } from "@pos/api-client";
import { api } from "../../../api";
import { useStore } from "../../../session";
import { formatDateTime, formatMoney } from "../../../format";
import { errorMessage, showError } from "../../../errors";
import { Badge, Button, Card, Empty, H1, H2, Loading, Muted, Row, s } from "../../../ui";
import { colors, space } from "../../../theme";
import { FolioSheet, type FolioKind } from "../FolioSheet";
import { RoomPicker } from "../RoomPicker";
import { formatDay, isBalanceError, methodLabel, propertyToday, statusLabel, statusTone } from "../util";

/** One reservation: guest, stay, room, folio, and the front-desk actions for its status. */
export function ReservationScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const navigation = useNavigation();
  const { store, currency } = useStore();
  const [r, setR] = useState<Reservation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [sheet, setSheet] = useState<{ kind: FolioKind; suggested?: number; hint?: string } | null>(null);
  const [picking, setPicking] = useState<"assign" | "checkin" | null>(null);
  const m = (n: number) => formatMoney(n, currency);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const v = await api.hotel.reservation(store.id, id);
      setR(v);
      setError(null);
      return v;
    } catch (e) {
      setError(errorMessage(e));
      return null;
    } finally {
      setRefreshing(false);
    }
  }, [store.id, id]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (r) navigation.setOptions({ title: r.confirmationNo });
  }, [navigation, r]);

  if (error && !r) return <Empty text={error} />;
  if (!r) return <Loading />;

  const folio = r.folio;
  const today = propertyToday(store.timezone);
  const balance = folio?.balance ?? r.balance;

  const act = async (name: string, f: () => Promise<Reservation>, title = "Could not do that") => {
    setBusy(name);
    try {
      setR(await f());
    } catch (e) {
      showError(e, title);
    } finally {
      setBusy(null);
    }
  };

  const post = async (e: FolioInput) => {
    try {
      setR(await api.hotel.post(store.id, r.id, e));
      setSheet(null);
    } catch (err) {
      showError(err, "Could not post to the folio");
    }
  };

  const checkIn = (roomId?: string) => act("checkin", () => api.hotel.checkIn(store.id, r.id, roomId), "Could not check in");

  const checkOut = async () => {
    setBusy("checkout");
    try {
      setR(await api.hotel.checkOut(store.id, r.id));
    } catch (e) {
      if (isBalanceError(e)) {
        // The bill isn't settled: show what is due (remaining nights included) and offer to take it.
        const fresh = (await load()) ?? r;
        const due = fresh.folio?.dueAtCheckout ?? fresh.balance;
        if (due > 0) {
          Alert.alert("Payment due", `The guest owes ${m(due)} (remaining nights included). Take the payment, then check out.`, [
            { text: "Not now", style: "cancel" },
            { text: "Take payment", onPress: () => setSheet({ kind: "payment", suggested: due, hint: `Due at check-out: ${m(due)}` }) },
          ]);
        } else {
          Alert.alert("Refund due", `The guest has overpaid ${m(-due)}. Give a refund, then check out.`, [
            { text: "Not now", style: "cancel" },
            { text: "Refund", onPress: () => setSheet({ kind: "refund", suggested: -due, hint: `Overpaid: ${m(-due)}` }) },
          ]);
        }
      } else showError(e, "Could not check out");
    } finally {
      setBusy(null);
    }
  };

  const confirm = (title: string, message: string, label: string, f: () => void) =>
    Alert.alert(title, message, [
      { text: "Back", style: "cancel" },
      { text: label, style: "destructive", onPress: f },
    ]);

  const onPickRoom = (roomId: string) => {
    const mode = picking;
    setPicking(null);
    if (mode === "checkin") checkIn(roomId);
    else act("assign", () => api.hotel.assignRoom(store.id, r.id, roomId), "Could not assign the room");
  };

  const arrived = r.arrival <= today;
  const actions: ReactElement[] = [];
  if (r.status === "confirmed") {
    if (arrived)
      actions.push(
        <Button
          key="checkin"
          title={r.room ? `Check in · Room ${r.room.number}` : "Check in…"}
          big
          loading={busy === "checkin"}
          onPress={() => (r.room ? checkIn() : setPicking("checkin"))}
        />,
      );
    actions.push(
      <Button key="assign" title={r.room ? "Change room" : "Assign room"} variant="secondary" loading={busy === "assign"} onPress={() => setPicking("assign")} />,
      <Button key="deposit" title="Take deposit" variant="secondary" onPress={() => setSheet({ kind: "payment" })} />,
    );
    if (arrived)
      actions.push(
        <Button
          key="noshow"
          title="Mark no-show"
          variant="danger"
          loading={busy === "noshow"}
          onPress={() => confirm("Mark as no-show?", "The room is released.", "No-show", () => act("noshow", () => api.hotel.noShow(store.id, r.id)))}
        />,
      );
    else
      actions.push(
        <Button
          key="cancel"
          title="Cancel reservation"
          variant="danger"
          loading={busy === "cancel"}
          onPress={() => confirm("Cancel this reservation?", "The room is released.", "Cancel it", () => act("cancel", () => api.hotel.cancel(store.id, r.id)))}
        />,
      );
  } else if (r.status === "checked_in") {
    actions.push(
      <Button key="checkout" title="Check out" big loading={busy === "checkout"} onPress={checkOut} />,
      <Row key="money" style={{ gap: space.sm }}>
        <Button title="Add charge" variant="secondary" style={{ flex: 1 }} onPress={() => setSheet({ kind: "charge" })} />
        <Button
          title="Take payment"
          variant="secondary"
          style={{ flex: 1 }}
          onPress={() => setSheet({ kind: "payment", suggested: folio?.dueAtCheckout, hint: folio ? `Due at check-out: ${m(folio.dueAtCheckout)}` : undefined })}
        />
      </Row>,
      <Button key="move" title="Move room" variant="secondary" loading={busy === "assign"} onPress={() => setPicking("assign")} />,
    );
  } else if (balance > 0) {
    actions.push(<Button key="pay" title="Take payment" variant="secondary" onPress={() => setSheet({ kind: "payment", suggested: balance })} />);
  }
  if (balance < 0)
    actions.push(
      <Button
        key="refund"
        title={`Refund ${m(-balance)}`}
        variant="danger"
        onPress={() => setSheet({ kind: "refund", suggested: -balance, hint: `Overpaid: ${m(-balance)}` })}
      />,
    );

  return (
    <View style={s.screen}>
      <ScrollView
        contentContainerStyle={[s.content, { maxWidth: 720, width: "100%", alignSelf: "center" }]}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load()} />}
      >
        <Card style={{ gap: space.sm }}>
          <Row style={{ justifyContent: "space-between" }}>
            <View style={{ flex: 1 }}>
              <H1>{r.guest.name}</H1>
              <Muted>{r.confirmationNo}</Muted>
            </View>
            <Badge text={statusLabel[r.status]} tone={statusTone(r.status)} />
          </Row>
          {r.guest.phone ? (
            <Text style={[s.body, { color: colors.primary }]} onPress={() => Linking.openURL(`tel:${r.guest.phone}`)}>
              {r.guest.phone}
            </Text>
          ) : null}
          {r.guest.email ? <Muted>{r.guest.email}</Muted> : null}
        </Card>

        <Card style={{ gap: space.xs }}>
          <H2>Stay</H2>
          <Info label="Dates" value={`${formatDay(r.arrival)} → ${formatDay(r.departure)} · ${r.nights} night${r.nights === 1 ? "" : "s"}`} />
          <Info label="Room" value={`${r.room ? `Room ${r.room.number}` : "Not assigned"} · ${r.roomType.name}`} />
          <Info label="Guests" value={`${r.adults} adult${r.adults === 1 ? "" : "s"}${r.children ? `, ${r.children} child${r.children === 1 ? "" : "ren"}` : ""}`} />
          <Info label="Rate" value={`${m(r.rate)} / night`} />
          {r.checkedInAt ? <Info label="Checked in" value={formatDateTime(r.checkedInAt)} /> : null}
          {r.checkedOutAt ? <Info label="Checked out" value={formatDateTime(r.checkedOutAt)} /> : null}
          {r.notes ? <Muted>{r.notes}</Muted> : null}
        </Card>

        {actions.length ? <View style={{ gap: space.sm }}>{actions}</View> : null}

        {folio ? (
          <Card style={{ gap: space.sm }}>
            <H2>Folio</H2>
            {folio.entries.length === 0 ? <Muted>Nothing posted yet.</Muted> : null}
            {folio.entries.map((e) => (
              <EntryRow key={e.id} e={e} m={m} />
            ))}
            <View style={{ borderTopWidth: 1, borderTopColor: colors.border, paddingTop: space.sm, gap: space.xs }}>
              <Info label="Charges" value={m(folio.charges)} />
              {folio.tax ? <Info label="  of which tax" value={m(folio.tax)} /> : null}
              <Info label="Payments" value={m(folio.payments)} />
              {folio.refunds ? <Info label="Refunds" value={m(folio.refunds)} /> : null}
              <Row style={{ justifyContent: "space-between" }}>
                <Text style={s.h2}>{balance < 0 ? "Overpaid" : "Balance"}</Text>
                <Text style={[s.h2, { color: balance > 0 ? colors.danger : balance < 0 ? colors.warning : colors.success }]}>{m(Math.abs(balance))}</Text>
              </Row>
              {folio.unpostedNights > 0 ? (
                <Muted>
                  {folio.unpostedNights} night{folio.unpostedNights === 1 ? "" : "s"} not posted yet ({m(folio.unpostedRoomCharges)})
                </Muted>
              ) : null}
              {r.status === "confirmed" || r.status === "checked_in" ? <Info label="Due at check-out" value={m(folio.dueAtCheckout)} bold /> : null}
            </View>
          </Card>
        ) : null}
      </ScrollView>

      <FolioSheet
        kind={sheet?.kind ?? null}
        suggested={sheet?.suggested}
        hint={sheet?.hint}
        currency={currency}
        onSubmit={post}
        onClose={() => setSheet(null)}
      />
      <RoomPicker visible={picking !== null} storeId={store.id} reservation={r} onPick={onPickRoom} onClose={() => setPicking(null)} />
    </View>
  );
}

function Info({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <Row style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
      <Text style={s.muted}>{label}</Text>
      <Text style={[s.body, { flexShrink: 1, textAlign: "right" }, bold && { fontWeight: "700" }]}>{value}</Text>
    </Row>
  );
}

const kindLabel: Record<FolioEntry["kind"], string> = { room: "Room", charge: "Charge", payment: "Payment", refund: "Refund" };

function EntryRow({ e, m }: { e: FolioEntry; m: (n: number) => string }) {
  const credit = e.kind === "payment";
  const title = e.description || (e.kind === "room" && e.night ? `Room · ${formatDay(e.night)}` : kindLabel[e.kind]);
  const sub = [kindLabel[e.kind], e.method ? methodLabel[e.method] : "", e.reference, formatDateTime(e.createdAt)].filter(Boolean).join(" · ");
  return (
    <Row style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
      <View style={{ flex: 1 }}>
        <Text style={s.body}>{title}</Text>
        <Muted>{sub}</Muted>
      </View>
      <Text style={[s.body, { fontWeight: "600", color: credit ? colors.success : colors.text }]}>
        {credit ? "−" : ""}
        {m(e.amount)}
      </Text>
    </Row>
  );
}
