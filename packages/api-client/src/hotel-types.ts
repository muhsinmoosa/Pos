// Hotel module: /businesses/:bid/hotel/… and /stores/:sid/hotel/…
// Dates are hotel nights "YYYY-MM-DD": a stay from arrival to departure covers arrival … departure−1.
import type { PaymentMethod } from "./types";

export type Housekeeping = "clean" | "dirty" | "inspected";
export type ReservationStatus = "confirmed" | "checked_in" | "checked_out" | "cancelled" | "no_show";
export type BookingSource = "walk_in" | "phone" | "email" | "website" | "ota" | "other";

/** Business-wide room type and its rate (per night, minor units; tax added or included per the business). */
export interface RoomType {
  id: string;
  businessId: string;
  name: string;
  code: string;
  baseRate: number;
  maxAdults: number;
  maxChildren: number;
  taxRateBps: number;
  description: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RoomTypeInput {
  name: string;
  code: string;
  baseRate: number;
  maxAdults?: number;
  maxChildren?: number;
  taxRateBps?: number;
  description?: string;
  active?: boolean;
}

export interface Room {
  id: string;
  storeId: string;
  roomTypeId: string;
  roomTypeName: string;
  number: string;
  floor: string;
  housekeeping: Housekeeping;
  outOfService: boolean;
  notes: string;
  active: boolean;
  updatedAt: string;
}

export interface RoomInput {
  roomTypeId: string;
  number: string;
  floor?: string;
  outOfService?: boolean;
  notes?: string;
  /** false removes the room (kept for old stays). Adding/re-activating counts against "hotel.rooms". */
  active?: boolean;
}

export interface Guest {
  id: string;
  name: string;
  phone: string;
  email: string;
  idType: string;
  idNumber: string;
  address: string;
  notes: string;
  createdAt: string;
}

export type GuestInput = Partial<Omit<Guest, "id" | "createdAt">> & { name: string };

export interface FolioEntry {
  id: string;
  kind: "room" | "charge" | "payment" | "refund";
  description: string;
  night: string | null;
  /** Always positive; kind says which way it counts. Charges include tax. */
  amount: number;
  tax: number;
  method: PaymentMethod | null;
  reference: string;
  postedBy: string;
  createdAt: string;
}

export interface Folio {
  entries: FolioEntry[];
  charges: number;
  tax: number;
  payments: number;
  refunds: number;
  /** charges − payments + refunds; > 0 the guest owes, < 0 overpaid. Check-out needs 0. */
  balance: number;
  unpostedNights: number;
  unpostedRoomCharges: number;
  /** What the guest owes when leaving on the booked date. */
  dueAtCheckout: number;
}

export interface Reservation {
  id: string;
  storeId: string;
  number: number;
  /** e.g. "MAIN-R00042" */
  confirmationNo: string;
  status: ReservationStatus;
  source: BookingSource;
  arrival: string;
  departure: string;
  nights: number;
  adults: number;
  children: number;
  /** Per night. */
  rate: number;
  taxRateBps: number;
  notes: string;
  guest: Guest;
  roomType: { id: string; name: string; code: string };
  room: { id: string; number: string } | null;
  balance: number;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  /** In single-reservation answers. */
  folio?: Folio;
}

export interface ReservationInput {
  /** An existing guest, or `guest` to create one. */
  guestId?: string;
  guest?: GuestInput;
  roomTypeId: string;
  /** Optional: assign a room now (else assign before check-in). */
  roomId?: string;
  arrival: string;
  departure: string;
  adults?: number;
  children?: number;
  /** Per night; default the room type's base rate. */
  rate?: number;
  source?: BookingSource;
  notes?: string;
}

/** Upcoming stays can change everything; in-house stays only the departure (and guests, rate, notes). */
export interface ReservationUpdate {
  roomTypeId?: string;
  arrival?: string;
  departure: string;
  adults: number;
  children: number;
  rate: number;
  notes: string;
}

export type FolioInput =
  | { kind: "charge"; description: string; amount: number; taxRateBps?: number }
  | { kind: "payment" | "refund"; method: PaymentMethod; amount: number; reference?: string; description?: string };

export interface TypeAvailability {
  roomType: RoomType;
  /** Rooms of the type in service. */
  rooms: number;
  /** Free for every night of the range. */
  free: number;
}

export interface BoardRoom {
  room: Room;
  occupant: Reservation | null;
  arriving: Reservation | null;
  departing: boolean;
}

export interface HotelDailyReport {
  date: string;
  rooms: number;
  occupied: number;
  occupancyBps: number;
  roomRevenue: number;
  adr: number;
  revpar: number;
  otherCharges: number;
  arrivals: number;
  departures: number;
  noShows: number;
  payments: Record<PaymentMethod, number>;
  pendingAudits: number;
}

export interface NightAuditResult {
  night: string;
  posted: number;
  pendingArrivals: number;
}
