import type { CustomerSession } from "../growth/types";

export const originalGuestAccessVersion = 1;
export function guestAccessPath(orderId: string) {
  return `/customer/orders/${encodeURIComponent(orderId)}/guest-access`;
}
export type CustomerGuestAccess = {
  status: "ACTIVE" | "EXPIRED" | "CLOSED" | "NO_LINK";
  expiresAt: string | null;
  serverNow: string;
  canClaimOnDevice: boolean;
  version: number;
};
export const SAVED_LINK_KEY = "dormprint:savedAccessLinks:v1";
/** The first exchange keeps the checkout-time link; a reset increments it. */
export type SavedAccessLink = {
  url: string;
  /** Missing until the order page has matched a freshly exchanged link. */
  version?: number;
};
export type SavedAccessLinks = Record<string, SavedAccessLink>;
export function guestOrderLink(origin: string, orderId: string, token: string) {
  const url = new URL("/u/order-link", origin);
  url.searchParams.set("orderId", orderId);
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}
function parseSavedAccessLink(value: unknown): SavedAccessLink | null {
  if (typeof value === "string")
    return value.includes("#token=")
      ? { url: value, version: originalGuestAccessVersion }
      : null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { url, version } = value as { url?: unknown; version?: unknown };
  if (typeof url !== "string" || !url.includes("#token=")) return null;
  if (version === undefined) return { url };
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    return null;
  return { url, version };
}
export function readSavedAccessLinks(): SavedAccessLinks {
  try {
    const raw = window.sessionStorage.getItem(SAVED_LINK_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const entries: [string, SavedAccessLink][] = [];
    for (const [orderId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      const link = parseSavedAccessLink(value);
      if (link) entries.push([orderId, link]);
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}
export function writeSavedAccessLinks(links: SavedAccessLinks) {
  try {
    if (Object.keys(links).length === 0)
      window.sessionStorage.removeItem(SAVED_LINK_KEY);
    else window.sessionStorage.setItem(SAVED_LINK_KEY, JSON.stringify(links));
  } catch {
    /* 隐私模式或配额异常时静默降级为内存态 */
  }
}
type ClockSample = Pick<
  CustomerGuestAccess,
  "status" | "expiresAt" | "serverNow"
>;
export function guestAccessStatus(sample: ClockSample, elapsed: number) {
  if (sample.status !== "ACTIVE") return sample.status;
  return !sample.expiresAt ||
    Date.parse(sample.expiresAt) <=
      Date.parse(sample.serverNow) + Math.max(0, elapsed)
    ? "EXPIRED"
    : "ACTIVE";
}
export function guestAccessRemaining(sample: ClockSample, elapsed: number) {
  const hours = Math.max(
    0,
    Math.floor(
      (Date.parse(sample.expiresAt || "") -
        Date.parse(sample.serverNow) -
        Math.max(0, elapsed)) /
        3600000,
    ),
  );
  return hours
    ? `剩余 ${Math.floor(hours / 24)} 天 ${hours % 24} 小时`
    : "不足 1 小时";
}
export function ownsAccountOrder(
  order: { ownerAccountId?: string | null; accessKind?: string },
  customer: CustomerSession,
) {
  return (
    customer.authKind === "REGISTERED" &&
    !!order.ownerAccountId &&
    order.ownerAccountId === customer.account?.id
  );
}
