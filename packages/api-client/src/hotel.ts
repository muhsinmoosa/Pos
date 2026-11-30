import type { Query, Requester } from "./http";
import { qs } from "./http";
import type { Page } from "./types";
import type {
  BoardRoom,
  FolioInput,
  Guest,
  GuestInput,
  HotelDailyReport,
  Housekeeping,
  NightAuditResult,
  Reservation,
  ReservationInput,
  ReservationStatus,
  ReservationUpdate,
  Room,
  RoomInput,
  RoomType,
  RoomTypeInput,
  TypeAvailability,
} from "./hotel-types";

/** Hotel module routes. Only for businesses with "hotel" in `modules` (others answer 404). A store is a property. */
export class HotelClient {
  constructor(private request: Requester) {}

  private b = (bid: string, path: string) => `/businesses/${bid}/hotel${path}`;
  private s = (sid: string, path: string, q?: Query) => `/stores/${sid}/hotel${path}${qs(q)}`;

  // Room types and rates (business-wide; owners/admins edit)
  roomTypes = (bid: string) => this.request<RoomType[]>("GET", this.b(bid, "/room-types"));
  createRoomType = (bid: string, t: RoomTypeInput) => this.request<RoomType>("POST", this.b(bid, "/room-types"), t);
  updateRoomType = (bid: string, id: string, t: RoomTypeInput) =>
    this.request<RoomType>("PUT", this.b(bid, `/room-types/${id}`), t);

  // Rooms (per property; managers edit). Free plan: 10 rooms ("hotel.rooms").
  rooms = (sid: string, all?: boolean) => this.request<Room[]>("GET", this.s(sid, "/rooms", { all }));
  createRoom = (sid: string, r: RoomInput) => this.request<Room>("POST", this.s(sid, "/rooms"), r);
  updateRoom = (sid: string, id: string, r: RoomInput) => this.request<Room>("PUT", this.s(sid, `/rooms/${id}`), r);
  /** Housekeepers and the front desk. */
  setHousekeeping = (sid: string, roomId: string, status: Housekeeping) =>
    this.request<Room>("PUT", this.s(sid, `/rooms/${roomId}/housekeeping`), { status });
  /** Every room with its occupant, today's arrival and departure (default today in the property). */
  board = (sid: string, date?: string) => this.request<BoardRoom[]>("GET", this.s(sid, "/board", { date }));
  /** Free rooms per type for every night from `from` to `to` (exclusive). */
  availability = (sid: string, from: string, to: string) =>
    this.request<TypeAvailability[]>("GET", this.s(sid, "/availability", { from, to }));

  // Guests (business-wide; found from any property)
  guests = (sid: string, q?: string) => this.request<Guest[]>("GET", this.s(sid, "/guests", { q }));
  createGuest = (sid: string, g: GuestInput) => this.request<Guest>("POST", this.s(sid, "/guests"), g);
  updateGuest = (sid: string, id: string, g: GuestInput) => this.request<Guest>("PUT", this.s(sid, `/guests/${id}`), g);

  // Reservations (front desk)
  /** arriving=today&status=confirmed → arrivals; status=checked_in → in house; leaving=today → departures. */
  reservations = (
    sid: string,
    q?: {
      status?: ReservationStatus;
      date?: string;
      arriving?: string;
      leaving?: string;
      q?: string;
      limit?: number;
      offset?: number;
    },
  ) => this.request<Page<Reservation>>("GET", this.s(sid, "/reservations", q));
  reservation = (sid: string, id: string) => this.request<Reservation>("GET", this.s(sid, `/reservations/${id}`));
  /** 409 conflict when no room of the type is free for every night, or the given room is taken. */
  createReservation = (sid: string, r: ReservationInput) =>
    this.request<Reservation>("POST", this.s(sid, "/reservations"), r);
  updateReservation = (sid: string, id: string, r: ReservationUpdate) =>
    this.request<Reservation>("PUT", this.s(sid, `/reservations/${id}`), r);
  /** A room of another type moves the stay to that type at the same rate (upgrade). In house = room move. */
  assignRoom = (sid: string, id: string, roomId: string) =>
    this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/assign`), { roomId });
  checkIn = (sid: string, id: string, roomId?: string) =>
    this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/check-in`), roomId ? { roomId } : {});
  /** Posts remaining nights (early departure: up to today); 422 field "balance" until the bill is settled. */
  checkOut = (sid: string, id: string) => this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/check-out`));
  cancel = (sid: string, id: string) => this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/cancel`));
  noShow = (sid: string, id: string) => this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/no-show`));
  /** Extra charge (in house), payment (also deposits before arrival) or refund (up to what was overpaid). */
  post = (sid: string, id: string, e: FolioInput) =>
    this.request<Reservation>("POST", this.s(sid, `/reservations/${id}/folio`), e);

  /** Posts one night's room charge for every in-house stay (default tonight). Safe to repeat. */
  nightAudit = (sid: string, date?: string) =>
    this.request<NightAuditResult>("POST", this.s(sid, "/night-audit"), date ? { date } : {});
  dailyReport = (sid: string, date?: string) =>
    this.request<HotelDailyReport>("GET", this.s(sid, "/reports/daily", { date }));
}
