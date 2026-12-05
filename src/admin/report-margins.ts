import type { components } from "../lib/api-schema";

export function parseInkCost(value: string): number | null {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value)) return null;
  const cents = Number(value) * 100;
  return cents <= 2147483647 ? cents : null;
}

type PrintFacts = Pick<
  components["schemas"]["BusinessRow"],
  "printRevenueCents" | "sheets" | "bwFaces" | "colorFaces"
>;

export function printMargin(
  row: PrintFacts,
  paper: number | null,
  blackInk: number | null,
  colorInk: number | null,
): number | null {
  if (
    row.printRevenueCents === null ||
    (row.sheets > 0 && paper === null) ||
    (row.bwFaces > 0 && blackInk === null) ||
    (row.colorFaces > 0 && colorInk === null)
  )
    return null;
  return (
    row.printRevenueCents -
    (row.sheets * (paper ?? 0) +
      row.bwFaces * (blackInk ?? 0) +
      row.colorFaces * (colorInk ?? 0))
  );
}
