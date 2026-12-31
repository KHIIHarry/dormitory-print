import { it, expect } from "vitest";
import type { Order } from "../src/lib/types";
import { orderBadgeStatus, taskStatus, aggregatePrintStatus } from "../src/lib/print-state";
it("unattempted segments do not inherit a sibling attempt", () => {
  expect(
    taskStatus(
      { printStatus: "ATTEMPTED", taskResults: { a: "ATTEMPTED" } },
      "b",
    ),
  ).toBe("PENDING");
});
it("all document segments must finish independently", () => {
  expect(aggregatePrintStatus(["a", "b"], { a: "COMPLETED" })).toBe("PENDING");
  expect(
    aggregatePrintStatus(["a", "b"], { a: "COMPLETED", b: "COMPLETED" }),
  ).toBe("COMPLETED");
});
it("photo tasks have a real completion condition", () => {
  expect(aggregatePrintStatus(["photo"], { photo: "ATTEMPTED" })).toBe(
    "ATTEMPTED",
  );
  expect(aggregatePrintStatus(["photo"], { photo: "COMPLETED" })).toBe(
    "COMPLETED",
  );
});

it("counts only files still being delivered when showing production progress", () => {
  const cancelled = { printStatus: "CANCELLED", bindingStatus: "NOT_REQUIRED" };
  const order = { status: "PENDING_PRINT", packingStatus: "BLOCKED", actualStartedAt: "now",
    files: [cancelled, { printStatus: "COMPLETED", bindingStatus: "READY" }] } as Order;
  expect(orderBadgeStatus(order)).toBe("READY_FOR_BINDING");
  expect(orderBadgeStatus({ ...order, files: order.files.slice(0, 1) })).toBe("FILES_CANCELLED");
  expect(orderBadgeStatus({ ...order, status: "CANCELLED" })).toBe("CANCELLED");
  expect(aggregatePrintStatus(["a", "b"], { a: "CANCELLED", b: "CANCELLED" })).toBe("CANCELLED");
  expect(aggregatePrintStatus(["a", "b"], { a: "CANCELLED" })).toBe("PENDING");
});
