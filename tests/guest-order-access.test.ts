import { afterEach, expect, it, vi } from "vitest";
import {
  guestAccessRemaining,
  guestAccessStatus,
  guestOrderLink,
  ownsAccountOrder,
  readSavedAccessLinks,
  SAVED_LINK_KEY,
  writeSavedAccessLinks,
} from "../src/customer/guest-order-policy";

it("counts down using elapsed local time from the server sample", () => {
  const sample = {
    status: "ACTIVE" as const,
    expiresAt: "2026-11-18T08:00:00Z",
    serverNow: "2026-11-17T07:30:00Z",
  };
  expect(guestAccessRemaining(sample, 0)).toBe("剩余 1 天 0 小时");
  expect(guestAccessRemaining(sample, 24 * 3600000)).toBe("不足 1 小时");
  expect(guestAccessStatus(sample, 24.5 * 3600000)).toBe("EXPIRED");
  expect(guestAccessStatus({ ...sample, status: "CLOSED" }, 0)).toBe("CLOSED");
});
it("only the matching registered owner bypasses guest access checks", () => {
  expect(
    ownsAccountOrder({ ownerAccountId: "a" }, {
      authKind: "REGISTERED",
      account: { id: "a" },
    } as any),
  ).toBe(true);
  expect(
    ownsAccountOrder({ ownerAccountId: "a" }, {
      authKind: "REGISTERED",
      account: { id: "b" },
    } as any),
  ).toBe(false);
  expect(
    ownsAccountOrder({ accessKind: "GUEST_OWNER" }, {
      authKind: "ANONYMOUS",
    } as any),
  ).toBe(false);
});

afterEach(() => vi.unstubAllGlobals());

it("builds the order link with the token in the fragment", () => {
  expect(guestOrderLink("https://print.example", "ORD-1", "token-1")).toBe(
    "https://print.example/u/order-link?orderId=ORD-1#token=token-1",
  );
});

it("migrates legacy links and only restores token-bearing versions", () => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    sessionStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  });
  const legacy = "https://print.example/u/order-link?orderId=o1#token=secret";
  const current = "https://print.example/u/order-link?orderId=o2#token=next";
  const pending = "https://print.example/u/order-link?orderId=o3#token=pending";
  values.set(
    SAVED_LINK_KEY,
    JSON.stringify({
      o1: legacy,
      o2: { url: current, version: 2 },
      o3: { url: pending },
      o4: { url: "https://print.example/u/order-link?orderId=o4", version: 1 },
      o5: { url: current, version: 0 },
      o6: "not a link",
    }),
  );
  expect(readSavedAccessLinks()).toEqual({
    o1: { url: legacy, version: 1 },
    o2: { url: current, version: 2 },
    o3: { url: pending },
  });

  writeSavedAccessLinks({
    o1: { url: legacy, version: 1 },
    o2: { url: current, version: 3 },
    o3: { url: pending },
  });
  expect(JSON.parse(values.get(SAVED_LINK_KEY)!)).toEqual({
    o1: { url: legacy, version: 1 },
    o2: { url: current, version: 3 },
    o3: { url: pending },
  });

  values.set(SAVED_LINK_KEY, "{");
  expect(readSavedAccessLinks()).toEqual({});
  writeSavedAccessLinks({});
  expect(values.has(SAVED_LINK_KEY)).toBe(false);
});
