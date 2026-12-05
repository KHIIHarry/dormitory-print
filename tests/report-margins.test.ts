import { expect, it } from "vitest";
import { printMargin, parseInkCost } from "../src/admin/report-margins";

const row = { bwFaces: 12, colorFaces: 5, sheets: 10, printRevenueCents: 520 };

it("estimates direct cost per face and per sheet without silently pricing missing inputs", () => {
  expect(parseInkCost("0.015")).toBe(1.5);
  expect(parseInkCost("0")).toBe(0);
  expect(parseInkCost("")).toBeNull();
  expect(parseInkCost("2e-2")).toBeNull();
  expect(printMargin(row, 10, 1.5, 20)).toBe(302);
  expect(printMargin(row, 10, 1.5, null)).toBeNull();
  expect(
    printMargin({ ...row, printRevenueCents: null }, 10, 1.5, 20),
  ).toBeNull();
  expect(printMargin({ ...row, colorFaces: 0 }, 10, 1.5, null)).toBe(402);
  expect(
    printMargin(
      { bwFaces: 0, colorFaces: 0, sheets: 0, printRevenueCents: 0 },
      null,
      null,
      null,
    ),
  ).toBe(0);
});
