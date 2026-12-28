import { expect, it } from "vitest";
import { printDefaults } from "../src/lib/print-options";
import type { Config } from "../src/lib/types";
it("uses free single sided for BW-only or color-only including images", () => {
  const prices = {
    bwSingle: 0,
    colorSingle: null,
    bwDuplex: null,
    colorDuplex: null,
  } as Config["prices"];
  expect(printDefaults(prices, 3)).toEqual({
    colorMode: "BW",
    sides: "SINGLE",
    flip: "NONE",
  });
  expect(printDefaults(prices, 1, true).colorMode).toBe("BW");
  const color = { ...prices, bwSingle: null, colorSingle: 10, colorDuplex: 15 };
  expect(printDefaults(color, 1)).toEqual({
    colorMode: "COLOR",
    sides: "SINGLE",
    flip: "NONE",
  });
  expect(printDefaults(color, 3).sides).toBe("DUPLEX");
});
