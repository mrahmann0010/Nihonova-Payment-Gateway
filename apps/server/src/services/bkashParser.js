// bkashParser.js — pure function that extracts structured payment data from
// a raw bKash SMS string using regular expressions.
//
// Returns a plain object with all parsed fields, or null if the text doesn't
// match any known bKash SMS pattern.
//
// Six patterns are handled:
//   1. Send Money received  — "You have received Tk <amount> from <phone>..."
//   2. Cash In deposit      — "You have received a deposit of BDT <amount> from ..."
//   3. Merchant / Pay Bill  — "Payment Tk <amount> to <merchant> from <phone>..."
//   4. iBanking deposit     — "You have received deposit from iBanking of Tk ..."
//   5. Agent Cash In        — "Cash In Tk <amount> from <phone> successful..."
//   6. Merchant till        — "You have received payment [of] Tk <amount> [from <phone>]..."
//
// MERCHANT ACCOUNT — pattern 6 is the merchant-account wording, and it is
// parked here on purpose, ahead of the structural work. It reports type
// 'received' like a personal-wallet payment, so these messages are parsed and
// stored today with no schema, route or parsePayment change.
//
// The consequence to know: nothing in the database currently tells a merchant
// payment apart from a personal one, and the "Ref" is matched but discarded
// (the Bkash model has no `ref` field — only Nagad does). Neither is lost
// permanently: every payment row stores the SMS verbatim in `rawMessage`, so
// an `accountType` field can be added and backfilled from it later.
//
// When that work happens: give pattern 6 its own type (e.g.
// 'merchant_received'), add that type to BKASH_INCOMING in parsePayment.js,
// capture the Ref, and derive accountType from the matched pattern rather than
// from any configuration. Account type is orthogonal to platform — a merchant
// till is still bKash — so it belongs in a field, not in a fourth collection.

const { bdtToUtc } = require('./timeUtil');

// ---------------------------------------------------------------------------
// Helper — strip commas from number strings like "1,200.00" → "1200.00"
// then parse to float. Returns NaN if the value is not a valid number.
// ---------------------------------------------------------------------------
function parseAmount(str) {
  return parseFloat(str.replace(/,/g, ''));
}

// ---------------------------------------------------------------------------
// Helper — convert the "dd/mm/yyyy hh:mm" timestamp found in bKash SMS text
// into a JavaScript Date object (UTC). bKash prints local BDT (UTC+6) time.
// ---------------------------------------------------------------------------
function parseBkashDate(dateStr, timeStr) {
  // dateStr e.g. "08/06/2026", timeStr e.g. "14:32"
  const [day, month, year] = dateStr.split('/').map(Number);
  const [hour, minute] = timeStr.split(':').map(Number);
  return bdtToUtc(year, month, day, hour, minute);
}

// ---------------------------------------------------------------------------
// Common sub-patterns reused across multiple regexes:
//   AMOUNT  — numeric value with optional commas and decimal part
//   TRXID   — alphanumeric transaction ID (6–12 characters)
//   PHONE   — 11-digit Bangladeshi number starting with 01
//   DATE    — dd/mm/yyyy
//   TIME    — hh:mm
// ---------------------------------------------------------------------------
const AMOUNT = '([\\d,]+(?:\\.\\d+)?)';
const TRXID  = '([A-Z0-9]{6,12})';
const PHONE  = '(01[0-9]{9})';
// Merchant-till SMS masks the customer's number, in one of two ways: the middle
// ("0164XXXX868") or everything but the last three digits ("XXXXXXXX527"). The
// X's stand in for digits, in place, so the string is still 11 characters.
// Scoped to pattern 6 on purpose — the personal-wallet formats print the number
// in full, and widening PHONE would let a masked number through everywhere.
const PHONE_MASKED = '(01[0-9X]{9}|X{8}[0-9]{3})';
const DATE   = '(\\d{2}/\\d{2}/\\d{4})';
const TIME   = '(\\d{2}:\\d{2})';

// ---------------------------------------------------------------------------
// Pattern 1 — Send Money received
// Example:
//   "You have received Tk 500.00 from 01712345678. Fee Tk 0.00.
//    Balance Tk 1,200.00. TrxID AB1234CDEF at 08/06/2026 14:32"
// ---------------------------------------------------------------------------
const RECEIVED_REGEX = new RegExp(
  `You have received Tk ${AMOUNT} from ${PHONE}\\.\\s*` +
  `(?:Ref [^.]+\\.\\s*)?` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Pattern 2 — Cash In deposit
// Example:
//   "You have received a deposit of BDT 30,000 from CZB
//    Fee BDT 0.00. Balance BDT 200,000. TrxID XXXXXXXXXX at 08/06/2026 14:32"
//
// Note: Cash In doesn't include a sender phone number in the SMS; the
// sender field is a branch/agent code like "CZB". We skip senderNumber here.
// ---------------------------------------------------------------------------
const DEPOSIT_REGEX = new RegExp(
  `You have received a deposit of (?:Tk|BDT) ${AMOUNT} from [^.]+\\.?\\s*` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Pattern 3 — Merchant payment / Pay Bill outgoing
// Example:
//   "Payment Tk 1,000.00 to Some Merchant from 01712345678.
//    Fee Tk 0.00. Balance Tk 200.00. TrxID XY9876GHIJ at 08/06/2026 15:10"
//
// The merchant name between "to" and "from" is variable length so we use a
// lazy wildcard that stops at the first " from ".
// ---------------------------------------------------------------------------
const PAYMENT_REGEX = new RegExp(
  `Payment (?:Tk|BDT) ${AMOUNT} to .+? from ${PHONE}\\.\\s*` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Pattern 4 — iBanking deposit
// Example:
//   "You have received deposit from iBanking of Tk 99.00 from Prime Bank.
//    Fee Tk 0.00. Balance Tk 23,324.44. TrxID DF844EE7SM at 08/06/2026 21:41"
//
// The bank name after "from" is variable; we stop at the period.
// No sender phone number is present in this format.
// ---------------------------------------------------------------------------
const IBANKING_REGEX = new RegExp(
  `You have received deposit from iBanking of (?:Tk|BDT) ${AMOUNT} from [^.]+\\.\\s*` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Pattern 5 — Agent Cash In
// Example:
//   "Cash In Tk 150.00 from 01841084718 successful. Fee Tk 0.00.
//    Balance Tk 120,587.57. TrxID DJO6H4QS7O at 24/10/2026 17:25"
//
// This is the agent-account wording for money arriving from a customer's
// wallet, so it carries a real sender phone number and counts as incoming.
// "successful" is optional — some handsets drop it.
// ---------------------------------------------------------------------------
const CASH_IN_REGEX = new RegExp(
  `Cash In (?:Tk|BDT) ${AMOUNT} from ${PHONE}(?:\\s+successful)?\\.\\s*` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Pattern 6 — Merchant till payment received
// Example:
//   "You have received payment Tk 100.00 from 01791234000. Ref Test Payment.
//    Fee Tk 0.00. Balance Tk 100.00. TrxID DK432CPXLP at 04/11/2026 22:43"
//
// Identical to pattern 1 apart from the inserted word "payment", which is the
// merchant-account wording. That one word is also why this stays a SEPARATE
// regex instead of a `(?:payment )?` option inside pattern 1: merging them
// would throw away the only thing that distinguishes the two account types,
// and that distinction is wanted later.
//
// The two are mutually exclusive — pattern 1 requires "received Tk" and will
// not match "received payment Tk" — so the matching order below is safe.
// "Ref" is optional and, as in pattern 1, matched without capturing.
//
// The sender may also arrive masked — "Tk 149.00 from 0164XXXX868. Fee Tk 0.00.
// Balance Tk 599.00. TrxID DK562PA0IQ at 05/11/2026 10:18" — so the phone is
// matched with PHONE_MASKED and stored exactly as the SMS printed it. The mask
// is the payment's only payer identity. For a client with requireSenderMatch, a
// mid-number mask cannot be matched by trailing digits, while "XXXXXXXX527" is
// matched on its last three digits alone; see senderMatches in routes/v1.js.
//
// A newer wording drops the payer entirely and adds "of" — "You have received
// payment of Tk 430.00. Fee Tk 0.00. Balance Tk 17,328.70. TrxID DLF2UQW946 at
// 15/12/2026 13:05" — so both are optional. With no number the parser yields a
// null sender and ingest falls back to the SMS originator, as for deposits.
// ---------------------------------------------------------------------------
const MERCHANT_REGEX = new RegExp(
  `You have received payment (?:of )?(?:Tk|BDT) ${AMOUNT}(?: from ${PHONE_MASKED})?\\.\\s*` +
  `(?:Ref [^.]+\\.\\s*)?` +
  `Fee (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `Balance (?:Tk|BDT) ${AMOUNT}\\.\\s*` +
  `TrxID ${TRXID} at ${DATE} ${TIME}`,
  'i'
);

// ---------------------------------------------------------------------------
// Main export — parseBkashSms(text)
//
// Tries each pattern in turn and returns a structured object on first match,
// or null if none match.
// ---------------------------------------------------------------------------
function parseBkashSms(text) {
  let match;

  // --- Pattern 1: Send Money received ---
  match = text.match(RECEIVED_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=phone 3=fee 4=balance 5=trxid 6=date 7=time
    const [, amount, senderNumber, fee, balance, trxid, date, time] = match;
    return {
      type: 'received',
      amount: parseAmount(amount),
      senderNumber,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // --- Pattern 2: Cash In deposit ---
  match = text.match(DEPOSIT_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=fee 3=balance 4=trxid 5=date 6=time
    const [, amount, fee, balance, trxid, date, time] = match;
    return {
      type: 'deposit',
      amount: parseAmount(amount),
      senderNumber: null,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // --- Pattern 3: Merchant payment ---
  match = text.match(PAYMENT_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=phone 3=fee 4=balance 5=trxid 6=date 7=time
    const [, amount, senderNumber, fee, balance, trxid, date, time] = match;
    return {
      type: 'payment',
      amount: parseAmount(amount),
      senderNumber,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // --- Pattern 4: iBanking deposit ---
  match = text.match(IBANKING_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=fee 3=balance 4=trxid 5=date 6=time
    const [, amount, fee, balance, trxid, date, time] = match;
    return {
      type: 'ibanking_deposit',
      amount: parseAmount(amount),
      senderNumber: null,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // --- Pattern 5: Agent Cash In ---
  match = text.match(CASH_IN_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=phone 3=fee 4=balance 5=trxid 6=date 7=time
    const [, amount, senderNumber, fee, balance, trxid, date, time] = match;
    return {
      type: 'cash_in',
      amount: parseAmount(amount),
      senderNumber,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // --- Pattern 6: Merchant till payment received ---
  match = text.match(MERCHANT_REGEX);
  if (match) {
    // Capture groups: 1=amount 2=phone 3=fee 4=balance 5=trxid 6=date 7=time
    const [, amount, senderNumber, fee, balance, trxid, date, time] = match;
    return {
      // Deliberately 'received', not a merchant-specific type: BKASH_INCOMING
      // in parsePayment.js already accepts it, so these payments are stored
      // without touching anything outside this file. See the MERCHANT ACCOUNT
      // note at the top before changing this.
      type: 'received',
      amount: parseAmount(amount),
      // Absent in the "payment of Tk" wording; null, not undefined, like the
      // other senderless patterns.
      senderNumber: senderNumber || null,
      fee: parseAmount(fee),
      balance: parseAmount(balance),
      trxid: trxid.toUpperCase(),
      bkashTimestamp: parseBkashDate(date, time),
      rawDate: date,
      rawTime: time,
    };
  }

  // No pattern matched — caller decides what to do (save as unmatched).
  return null;
}

module.exports = parseBkashSms;
