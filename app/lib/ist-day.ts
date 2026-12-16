// The calendar day (YYYY-MM-DD) of a moment in INDIA time. Dates in the sheet, the CSV and the Google Sheet use it, so an order placed at 1 am on the 11th
// shows as the 11th (the UTC date would say the 10th) and agrees with the day counters, which also run on India time (the server sets TZ=Asia/Kolkata).
const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });

export function istDay(d: Date | string | null | undefined): string {
  if (!d) return "";
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? "" : fmt.format(x);
}
