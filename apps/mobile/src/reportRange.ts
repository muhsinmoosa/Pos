// Pure (no imports), so it is unit-tested with plain node.

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const shiftDate = (date: string, days: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return localDate(new Date(y, m - 1, d + days));
};

/** Report periods offered on mobile, as from/to dates (local, inclusive). */
export const PERIODS = ["today", "yesterday", "week", "month", "lastMonth"] as const;
export type Period = (typeof PERIODS)[number];
export const periodName: Record<Period, string> = { today: "Today", yesterday: "Yesterday", week: "This week", month: "This month", lastMonth: "Last month" };

export function periodRange(p: Period, now = new Date()): { from: string; to: string } {
  const today = localDate(now);
  switch (p) {
    case "today":
      return { from: today, to: today };
    case "yesterday":
      return { from: shiftDate(today, -1), to: shiftDate(today, -1) };
    case "week": {
      const back = (now.getDay() + 6) % 7; // weeks start on Monday
      return { from: shiftDate(today, -back), to: today };
    }
    case "month":
      return { from: today.slice(0, 8) + "01", to: today };
    case "lastMonth": {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: localDate(first), to: localDate(last) };
    }
  }
}

/** The whole calendar month a date ("YYYY-MM-DD") falls in: GSTR-1 is filed per month. */
export function monthRange(date: string): { from: string; to: string } {
  const [y, m] = date.split("-").map(Number);
  return { from: `${y}-${pad(m)}-01`, to: localDate(new Date(y, m, 0)) };
}
