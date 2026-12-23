import { expect, it } from "vitest";
import { deviceTurn } from "../src/courier/camera-orientation";

it("holds the last stable orientation when pointing down or crossing a diagonal", () => {
  expect(deviceTurn(0, 80, 0)).toBe(90);
  expect(deviceTurn(0, -80, 0)).toBe(-90);
  expect(deviceTurn(4, -5, 90)).toBe(90);
  expect(deviceTurn(44, 85, -90)).toBe(-90);
  expect(deviceTurn(null, null, 0)).toBe(0);
  expect(deviceTurn(78, 65, -90)).toBe(0);
  expect(deviceTurn(170, -60, 0)).toBe(90);
});
