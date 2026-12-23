export type QuarterTurn = -90 | 0 | 90;

// A phone can remain in portrait lock even while the courier turns it sideways.
// Project gravity onto the two screen axes. Keep the last stable reading when
// pointing down at a parcel or passing through a diagonal.
export function deviceTurn(
  beta: number | null,
  gamma: number | null,
  last: QuarterTurn,
): QuarterTurn {
  if (beta == null || gamma == null) return last;
  const radians = Math.PI / 180;
  const x = Math.cos(beta * radians) * Math.sin(gamma * radians);
  const y = Math.sin(beta * radians);
  if (Math.hypot(x, y) < 0.3) return last;
  if (Math.abs(x) > Math.abs(y) * 1.2) return x > 0 ? 90 : -90;
  return Math.abs(y) > Math.abs(x) * 1.2 ? 0 : last;
}

// Only reorient a portrait stream in the phone's landscape viewfinder.
// A desktop window being wider than tall says nothing about the camera.
export function viewfinderTurn(): QuarterTurn {
  if (!matchMedia("(orientation: landscape) and (max-height: 540px)").matches)
    return 0;
  const angle = screen.orientation?.angle || window.orientation;
  return angle === 270 || angle === -90 ? 90 : -90;
}

let permissionRequested = false;
export async function watchDeviceTurn(
  signal: AbortSignal,
  update: (turn: QuarterTurn) => void,
) {
  // iOS requires a user gesture. Denial must never prevent taking a photo.
  const orientation =
    window.DeviceOrientationEvent as typeof DeviceOrientationEvent & {
      requestPermission?: () => Promise<string>;
    };
  if (!permissionRequested && orientation?.requestPermission) {
    permissionRequested = true;
    try {
      await orientation.requestPermission();
    } catch {
      // Continue with screen orientation and manual rotation.
    }
  }
  if (signal.aborted) return;
  let last: QuarterTurn = 0;
  window.addEventListener(
    "deviceorientation",
    ({ beta, gamma }) => {
      last = deviceTurn(beta, gamma, last);
      update(last);
    },
    { signal },
  );
}

export function drawPhoto(
  frame: HTMLCanvasElement,
  source: HTMLVideoElement | HTMLCanvasElement,
  turn: QuarterTurn,
  crop = 1,
) {
  const width =
    source instanceof HTMLVideoElement ? source.videoWidth : source.width;
  const height =
    source instanceof HTMLVideoElement ? source.videoHeight : source.height;
  const scale = Math.min(1, 1920 / Math.max(width, height));
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  frame.width = turn ? h : w;
  frame.height = turn ? w : h;
  const context = frame.getContext("2d");
  if (!context) throw new Error("无法绘制拍摄画面");
  context.translate(frame.width / 2, frame.height / 2);
  context.rotate((turn * Math.PI) / 180);
  context.drawImage(
    source,
    (width - width / crop) / 2,
    (height - height / crop) / 2,
    width / crop,
    height / crop,
    -w / 2,
    -h / 2,
    w,
    h,
  );
}
