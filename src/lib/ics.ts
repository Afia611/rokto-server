import type { DonationCommitment } from "./donation.js";

/**
 * Calendar (.ics) generation for accepted donation commitments.
 *
 * The stored donation date/time are Bangladesh local wall-clock values, so
 * they are emitted directly with `TZID=Asia/Dhaka` (backed by a fixed +06
 * VTIMEZONE, since Bangladesh has no daylight saving). Only the appointment
 * title, hospital location and a generic reminder are included — never the
 * recipient's or requester's name, contact details or request message.
 */

export const ICS_TIMEZONE = "Asia/Dhaka";

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function parseDate(date: string): [number, number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new RangeError("Invalid donation date");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new RangeError("Invalid donation date");
  }
  return [year, month, day];
}

function parseTime(time: string): [number, number] {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new RangeError("Invalid donation time");
  return [Number(match[1]), Number(match[2])];
}

/** Local wall-clock timestamp in ICS basic format (`YYYYMMDDTHHMMSS`). */
function formatLocalDateTime(
  date: string,
  time: string,
  addHours = 0,
): string {
  const [year, month, day] = parseDate(date);
  const [hours, minutes] = parseTime(time);
  // UTC arithmetic is used purely as a calendar calculator for the local
  // wall-clock values; no timezone conversion is applied.
  const shifted = new Date(
    Date.UTC(year, month - 1, day, hours + addHours, minutes, 0),
  );
  return `${shifted.getUTCFullYear()}${pad2(shifted.getUTCMonth() + 1)}${pad2(
    shifted.getUTCDate(),
  )}T${pad2(shifted.getUTCHours())}${pad2(shifted.getUTCMinutes())}00`;
}

function formatUtcTimestamp(value: Date): string {
  return value
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/** Escapes text content per RFC 5545 (backslash, semicolon, comma, newline). */
export function escapeIcsText(value: string): string {
  return value
    .replace(/\r\n?|\n/g, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

/**
 * Folds content lines to at most 75 octets, continuing with CRLF + space.
 * Counts UTF-8 bytes so non-ASCII locations remain valid.
 */
function foldLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;

  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = 75;
  for (const character of line) {
    const characterBytes = encoder.encode(character).length;
    if (currentBytes + characterBytes > limit && current.length > 0) {
      parts.push(current);
      current = character;
      currentBytes = characterBytes;
      limit = 74; // continuation lines start with a single space
    } else {
      current += character;
      currentBytes += characterBytes;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts.map((part, index) => (index === 0 ? part : ` ${part}`)).join("\r\n");
}

export function buildDonationCommitmentIcs(
  commitment: Pick<
    DonationCommitment,
    | "id"
    | "hospitalName"
    | "fullAddress"
    | "recipientUpazila"
    | "recipientDistrict"
    | "donationDate"
    | "donationTime"
  >,
  now: Date = new Date(),
): string {
  const start = formatLocalDateTime(commitment.donationDate, commitment.donationTime);
  const end = formatLocalDateTime(commitment.donationDate, commitment.donationTime, 1);
  const location = [
    commitment.hospitalName,
    commitment.fullAddress,
    commitment.recipientUpazila,
    commitment.recipientDistrict,
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(", ");
  const description =
    "Rokto blood donation appointment. Please arrive on time at the hospital. If you cannot attend, contact the requester through Rokto.";

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Rokto//Blood Donation Commitment//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VTIMEZONE",
    `TZID:${ICS_TIMEZONE}`,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0600",
    "TZOFFSETTO:+0600",
    "TZNAME:+06",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    `UID:rokto-donation-commitment-${commitment.id}@rokto`,
    `DTSTAMP:${formatUtcTimestamp(now)}`,
    `DTSTART;TZID=${ICS_TIMEZONE}:${start}`,
    `DTEND;TZID=${ICS_TIMEZONE}:${end}`,
    `SUMMARY:${escapeIcsText("Blood donation appointment")}`,
    `LOCATION:${escapeIcsText(location)}`,
    `DESCRIPTION:${escapeIcsText(description)}`,
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ];

  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
