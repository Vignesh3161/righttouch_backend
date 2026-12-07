import crypto from "crypto";

/**
 * PII masking + bank-account hashing helpers for the KYC system.
 * Full identity numbers are only ever returned to the owning technician
 * (getMyTechnicianKyc); admin-facing reads must mask them.
 */

export const maskAadhaar = (a) => {
  if (!a) return a;
  const digits = String(a).replace(/\D/g, "");
  if (digits.length < 4) return a;
  return `XXXX-XXXX-${digits.slice(-4)}`;
};

export const maskPan = (p) => {
  if (!p) return p;
  const s = String(p);
  if (s.length < 4) return s;
  return `${"X".repeat(s.length - 4)}${s.slice(-4)}`;
};

export const maskAccount = (acc) => {
  if (!acc) return acc;
  const s = String(acc);
  if (s.length < 4) return s;
  return `${"X".repeat(s.length - 4)}${s.slice(-4)}`;
};

// UPI VPA looks like local@bank. Keep the first 2 chars of the local part and
// the bank handle, mask the rest (e.g. "jo****@okhdfcbank").
export const maskUpi = (upi) => {
  if (!upi) return upi;
  const s = String(upi);
  const at = s.indexOf("@");
  if (at <= 0) return s;
  const local = s.slice(0, at);
  if (local.length <= 2) return `**${s.slice(at)}`;
  return `${local.slice(0, 2)}${"*".repeat(local.length - 2)}${s.slice(at)}`;
};

// IFSC: keep the 4-letter bank code, mask the branch suffix.
export const maskIfsc = (ifsc) => {
  if (!ifsc) return ifsc;
  const s = String(ifsc);
  if (s.length < 8) return "XXXXXX";
  return `${s.slice(0, 4)}******`;
};

/**
 * Single source of truth for bank-account dedup. Both KYC write paths
 * (submitTechnicianBankDetails and User profile update) MUST use this.
 */
export const hashAccountNumber = (accountNumber) => {
  if (!accountNumber) return null;
  return crypto.createHash("sha256").update(String(accountNumber).trim()).digest("hex");
};

/**
 * Fingerprint of the exact bank/UPI details captured at verification time.
 * Recomputed before every payout and compared against the stored value —
 * if the technician's details changed after verification, the payout is
 * blocked until the account is re-verified.
 */
export const fingerprintBankDetails = (bankDetails = {}) => {
  const parts = [
    String(bankDetails.accountNumber || "").trim(),
    String(bankDetails.ifscCode || "").toUpperCase().trim(),
    String(bankDetails.upiId || "").toLowerCase().trim(),
  ];
  if (!parts[0] && !parts[2]) return null;
  return crypto.createHash("sha256").update(parts.join("|")).digest("hex");
};
