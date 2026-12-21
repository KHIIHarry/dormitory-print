// Image Capture extends MediaTrackCapabilities beyond the current TS DOM types.
type Point = { x: number; y: number };
type CameraCapabilities = MediaTrackCapabilities & {
  zoom?: { min: number; max: number; step?: number };
  torch?: boolean;
  focusMode?: string[];
};

export const initialLens = {
  zoom: 1,
  crop: 1,
  wide: false,
  torch: false,
  hasTorch: false,
  busy: false,
  focus: null as Point | null,
};

export function cameraLens(
  track: MediaStreamTrack,
  signal: AbortSignal,
  update: (lens: typeof initialLens) => void,
) {
  const caps: CameraCapabilities = track.getCapabilities?.() ?? {};
  const range = caps.zoom;
  const base = track.getSettings().zoom || 1;
  let motor = !!(range && range.min > 0 && range.max > range.min);
  let actual = base;
  let target = 1;
  let crop = 1;
  let torch = false;
  let hasTorch = !!caps.torch;
  let canFocus =
    !!caps.focusMode?.includes("single-shot") &&
    !!(
      navigator.mediaDevices.getSupportedConstraints?.() as {
        pointsOfInterest?: boolean;
      }
    )?.pointsOfInterest;
  let focus: Point | null = null;
  let applying = false;
  let queued = false;
  const wide = () => !!(motor && range && range.min <= base / 2);
  const publish = () => {
    if (!signal.aborted)
      update({
        zoom: target,
        crop,
        wide: wide(),
        torch,
        hasTorch,
        busy: applying,
        focus,
      });
  };

  // Keep only the latest gesture while the camera is adjusting. Some browsers
  // silently ignore unsupported constraints, so measure the actual zoom before
  // applying the remaining digital crop to both the preview and the JPEG.
  async function apply() {
    if (applying) {
      queued = true;
      return;
    }
    do {
      queued = false;
      const wanted = target;
      const options: {
        zoom?: number;
        torch?: boolean;
        pointsOfInterest?: Point[];
        focusMode?: string;
      } = {};
      if (motor && range) {
        const step = range.step || 0.01;
        const steps = Math.floor((wanted * base - range.min) / step + 1e-6);
        options.zoom = Math.min(
          range.max,
          Math.max(range.min, range.min + steps * step),
        );
      }
      if (hasTorch && (torch || track.getSettings().torch))
        options.torch = torch;
      if (focus) {
        options.focusMode = "single-shot";
        options.pointsOfInterest = [focus];
      }
      if (options.zoom === undefined && options.torch === undefined && !focus)
        break;
      applying = true;
      publish();
      try {
        await track.applyConstraints({
          advanced: [options as MediaTrackConstraintSet],
        });
        if (signal.aborted) return;
        const settings = track.getSettings();
        actual = settings.zoom || base;
        if (
          options.zoom !== undefined &&
          actual > wanted * base + 0.01 &&
          !queued
        ) {
          // Never simulate a wider field of view than the lens can provide.
          if (wanted < 1) motor = false;
          target = actual / base;
        }
        if (options.torch && !settings.torch) hasTorch = torch = false;
      } catch {
        if (signal.aborted) return;
        // Disable a rejected optional control before falling back to digital zoom.
        if (focus) {
          focus = null;
          canFocus = false;
          queued = true;
        } else if (hasTorch && (torch || track.getSettings().torch)) {
          hasTorch = torch = false;
          queued = true;
        } else {
          // Keep the ability to return to 1× if an intermediate step failed.
          motor = actual > base;
          target = Math.max(1, target, actual / base);
        }
      }
      applying = false;
    } while (queued && !signal.aborted);
    crop = Math.max(1, (target * base) / actual);
    publish();
  }
  publish();
  return {
    get zoom() {
      return target;
    },
    zoomTo(factor: number) {
      const min = wide() ? 0.5 : 1;
      const max = Math.max(
        3,
        Math.min(8, motor && range ? range.max / base : 3),
      );
      const next = Math.max(min, Math.min(max, Math.round(factor * 10) / 10));
      if (target === next) return;
      target = next;
      focus = null;
      void apply();
    },
    toggleTorch() {
      if (!hasTorch) return;
      torch = !torch;
      void apply();
    },
    focusAt(point: Point) {
      if (!canFocus) return;
      focus = {
        x: 0.5 + (point.x - 0.5) / crop,
        y: 0.5 + (point.y - 0.5) / crop,
      };
      void apply();
    },
  };
}
