import { describe, expect, it, vi } from "vitest";
import { cameraLens, initialLens } from "../src/courier/camera-lens";

function device(min = 0.5, max = 2) {
  const settings = { zoom: 1, torch: false };
  const controller = new AbortController();
  let view = initialLens;
  const apply = vi.fn(async ({ advanced }: MediaTrackConstraints) => {
    Object.assign(settings, advanced?.[0]);
  });
  const track = {
    getSettings: () => settings,
    getCapabilities: () => ({ zoom: { min, max, step: 0.1 }, torch: true }),
    applyConstraints: apply,
  } as unknown as MediaStreamTrack;
  const lens = cameraLens(track, controller.signal, (next) => {
    view = next;
  });
  return { lens, apply, settings, controller, view: () => view };
}

describe("delivery camera zoom", () => {
  it("uses the hardware range and crops only the remaining magnification", async () => {
    const { lens, view, settings } = device();
    expect(view().wide).toBe(true);
    lens.zoomTo(0.1);
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(settings.zoom).toBe(0.5);
    expect(view().crop).toBe(1);
    lens.zoomTo(3);
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(settings.zoom).toBe(2);
    expect(view().crop).toBe(1.5);
    lens.toggleTorch();
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(settings.torch).toBe(true);
    expect(settings.zoom).toBe(2);
  });

  it("coalesces rapid pinching and never doubles the preview while changing lenses", async () => {
    const { lens, view, apply, settings } = device(1, 4);
    expect(view().wide).toBe(false);
    lens.zoomTo(2);
    expect(view().crop).toBe(1);
    lens.zoomTo(2.3);
    lens.zoomTo(3);
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(apply).toHaveBeenCalledTimes(2);
    expect(settings.zoom).toBe(3);
    expect(view().crop).toBe(1);
  });

  it("keeps digital zoom when the browser ignores or refuses hardware controls", async () => {
    const { lens, view, apply } = device();
    apply.mockResolvedValueOnce(undefined);
    lens.zoomTo(2);
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(view().crop).toBe(2);
    apply.mockRejectedValueOnce(new Error("unsupported constraint"));
    lens.zoomTo(3);
    await vi.waitFor(() => expect(view().busy).toBe(false));
    expect(view()).toMatchObject({ crop: 3, wide: false });
  });

  it("discards queued adjustments once the camera is closed", async () => {
    const { lens, controller, apply } = device();
    lens.zoomTo(2);
    lens.zoomTo(1);
    controller.abort();
    await Promise.resolve();
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
