import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from "react";
import { Camera, Check, Grid3X3, RotateCcw, RotateCw, Zap, ZapOff } from "lucide-react";
import { drawPhoto, viewfinderTurn, watchDeviceTurn, type QuarterTurn } from "./camera-orientation";
import { cameraLens, initialLens } from "./camera-lens";
import { Button, Modal, Notice } from "../components/ui";

type Stage = "closed" | "opening" | "live" | "review" | "saving" | "error";

function cameraError(cause: unknown) {
  if (cause instanceof DOMException) {
    if (cause.name === "NotAllowedError" || cause.name === "SecurityError")
      return "请在手机和浏览器设置中为此网站开启相机权限，然后重试。";
    if (cause.name === "NotFoundError")
      return "没有找到摄像头，请使用带摄像头的手机现场拍照。";
  }
  return "无法启动相机，请关闭占用相机的应用，或在手机浏览器中打开此页重试。";
}

export function DeliveryCamera({
  disabled,
  label,
  onCapture,
}: {
  disabled: boolean;
  label: string;
  onCapture: (file: File) => void;
}) {
  const [stage, setStage] = useState<Stage>("closed");
  const [error, setError] = useState("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [lens, setLens] = useState(initialLens);
  const controls = useRef<ReturnType<typeof cameraLens> | null>(null);
  const [ratio, setRatio] = useState(9 / 16);
  const tilt = useRef<QuarterTurn>(0);
  const [screenTurn, setScreenTurn] = useState<QuarterTurn>(0);
  const turn = stage === "live" && ratio < 1 ? screenTurn : 0;
  const [grid, setGrid] = useState(false);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);
  const shotTime = useRef(0);
  const session = useRef<AbortController | null>(null);

  function distance() {
    const [a, b] = touches.current.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function startGesture(event: PointerEvent<HTMLDivElement>) {
    if (stage !== "live" || touches.current.size >= 2) return;
    const { pointerId, clientX: x, clientY: y } = event;
    if (event.isTrusted) event.currentTarget.setPointerCapture(pointerId);
    touches.current.set(pointerId, { x, y });
    if (touches.current.size === 2)
      pinch.current = {
        distance: Math.max(1, distance()),
        zoom: controls.current?.zoom ?? 1,
      };
  }

  function moveGesture(event: PointerEvent<HTMLDivElement>) {
    const { pointerId, clientX: x, clientY: y } = event;
    if (!touches.current.has(pointerId) || !pinch.current) return;
    touches.current.set(pointerId, { x, y });
    if (touches.current.size === 2)
      controls.current?.zoomTo(
        (pinch.current.zoom * distance()) / pinch.current.distance,
      );
  }

  function endGesture(event: PointerEvent<HTMLDivElement>) {
    const touch = touches.current.get(event.pointerId);
    if (!touch) return;
    if (
      !pinch.current &&
      event.type === "pointerup" &&
      Math.hypot(event.clientX - touch.x, event.clientY - touch.y) < 8
    ) {
      const rect = event.currentTarget.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      controls.current?.focusAt(
        turn === 90 ? { x: y, y: 1 - x } : turn === -90 ? { x: 1 - y, y: x } : { x, y },
      );
    }
    touches.current.delete(event.pointerId);
    if (!touches.current.size) pinch.current = null;
  }

  function close() {
    session.current?.abort();
    setStream(null);
    setStage("closed");
  }

  function fail(message: string) {
    session.current?.abort();
    setStream(null);
    setError(message);
    setStage("error");
  }

  const visible = stage !== "closed";
  useEffect(() => () => session.current?.abort(), []);
  useEffect(() => {
    if (!visible) return;
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", close);
    window.addEventListener("dormprint:identity", close);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", close);
      window.removeEventListener("dormprint:identity", close);
    };
  }, [visible]);

  async function open() {
    session.current?.abort();
    controls.current = null;
    setLens(initialLens);
    touches.current.clear();
    pinch.current = null;
    if (!window.isSecureContext)
      return fail("请使用 HTTPS 安全网址打开配送页，再现场拍照。");
    if (!navigator.mediaDevices?.getUserMedia)
      return fail("当前浏览器无法调用相机，请用手机系统浏览器打开此页。");

    const controller = new AbortController();
    session.current = controller;
    const { signal } = controller;
    tilt.current = 0;
    void watchDeviceTurn(signal, (value) => { tilt.current = value; });
    const syncScreen = () => setScreenTurn(viewfinderTurn());
    syncScreen();
    window.addEventListener("resize", syncScreen, { signal });
    window.addEventListener("orientationchange", syncScreen, { signal });
    screen.orientation?.addEventListener?.("change", syncScreen, { signal });
    setStage("opening");
    try {
      const source = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      });
      const stop = () => source.getTracks().forEach((track) => track.stop());
      // The permissions prompt can outlive the delivery task or modal.
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      source.getVideoTracks()[0].addEventListener(
        "ended",
        () => {
          fail("相机已断开，请重新打开相机。");
        },
        { signal },
      );
      controls.current = cameraLens(
        source.getVideoTracks()[0],
        signal,
        setLens,
      );
      setStream(source);
    } catch (cause) {
      if (!signal.aborted) fail(cameraError(cause));
    }
  }

  useEffect(() => {
    const element = video.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    const timeout = window.setTimeout(
      () => fail("未收到相机画面，请重新打开相机。"),
      12000,
    );
    const ready = () => {
      window.clearTimeout(timeout);
      setStage("live");
    };
    element.addEventListener("playing", ready, { once: true });
    void element.play().catch((cause) => {
      if (element.srcObject === stream) fail(cameraError(cause));
    });
    return () => {
      window.clearTimeout(timeout);
      element.removeEventListener("playing", ready);
      element.srcObject = null;
    };
  }, [stream]);

  function capture() {
    const source = video.current;
    const frame = canvas.current;
    const track = stream?.getVideoTracks()[0];
    if (
      !source ||
      !frame ||
      source.readyState < 2 ||
      source.paused ||
      !source.videoWidth ||
      !source.videoHeight ||
      track?.readyState !== "live" ||
      track.muted
    )
      return fail("相机画面已中断，请重新拍摄。");
    try {
      // Some browsers rotate the stream already. Never turn a landscape frame twice.
      const rotation = source.videoWidth < source.videoHeight
        ? viewfinderTurn() || tilt.current
        : 0;
      drawPhoto(frame, source, rotation, lens.crop);
      setRatio(frame.width / frame.height);
      shotTime.current = Date.now();
      session.current?.abort();
      setStream(null);
      setStage("review");
    } catch {
      fail("未能拍摄照片，请重新拍摄。");
    }
  }

  function rotatePhoto() {
    const frame = canvas.current;
    if (!frame || stage !== "review") return;
    try {
      const copy = document.createElement("canvas");
      drawPhoto(copy, frame, 90);
      drawPhoto(frame, copy, 0);
      setRatio(frame.width / frame.height);
    } catch {
      fail("未能旋转照片，请重新拍摄。");
    }
  }

  function confirm() {
    const frame = canvas.current;
    if (!frame || stage !== "review") return;
    const lastModified = shotTime.current;
    setStage("saving");
    frame.toBlob(
      (blob) => {
        if (canvas.current !== frame || !frame.isConnected) return;
        if (!blob?.size) return fail("未能保存照片，请重新拍摄。");
        close();
        onCapture(
          new File([blob], `delivery-${lastModified}.jpg`, {
            type: blob.type,
            lastModified,
          }),
        );
      },
      "image/jpeg",
      0.9,
    );
  }

  const review = stage === "review" || stage === "saving";
  const live = stage === "live";
  const presets = lens.wide ? [0.5, 1, 2, 3] : [1, 2, 3];
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        disabled={disabled}
        onClick={open}
      >
        <Camera size={18} aria-hidden="true" />
        {label}
      </Button>
      {visible && (
        <Modal
          title="现场拍照"
          className="delivery-camera"
          onClose={close}
          fullscreen
        >
          {stage === "error" ? (
            <div className="camera-error">
              <Notice type="error">{error}</Notice>
              <Button type="button" onClick={open}>
                重新打开相机
              </Button>
            </div>
          ) : (
            <>
              {review && (
                <div className="camera-tools">
                  <button
                    type="button"
                    aria-label="向右旋转照片"
                    disabled={stage === "saving"}
                    onClick={rotatePhoto}
                  >
                    <RotateCw size={21} />
                  </button>
                </div>
              )}
              {live && (
                <div className="camera-tools">
                  {lens.hasTorch && (
                    <button
                      type="button"
                      aria-label="补光灯"
                      aria-pressed={lens.torch}
                      onClick={() => controls.current?.toggleTorch()}
                    >
                      {lens.torch ? <Zap size={21} /> : <ZapOff size={21} />}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="构图网格"
                    aria-pressed={grid}
                    onClick={() => setGrid(!grid)}
                  >
                    <Grid3X3 size={20} />
                  </button>
                </div>
              )}
              <div className="delivery-viewfinder">
                <div
                  className="camera-frame"
                  style={{
                    "--ratio": ratio,
                    ...(turn && {
                      width: "min(100cqh, 100cqw * var(--ratio))",
                      transform: `rotate(${turn}deg)`,
                    }),
                  } as CSSProperties}
                  onPointerDown={startGesture}
                  onPointerMove={moveGesture}
                  onPointerUp={endGesture}
                  onPointerCancel={endGesture}
                  onLostPointerCapture={endGesture}
                >
                  {!review && (
                    <video
                      ref={video}
                      aria-label="相机实时画面"
                      muted
                      playsInline
                      onResize={({ currentTarget: source }) => {
                        if (source.videoHeight)
                          setRatio(source.videoWidth / source.videoHeight);
                      }}
                      onLoadedMetadata={({ currentTarget: source }) => {
                        if (source.videoHeight)
                          setRatio(source.videoWidth / source.videoHeight);
                      }}
                      style={{ transform: `scale(${lens.crop})` }}
                    />
                  )}
                  <canvas
                    ref={canvas}
                    hidden={!review}
                    aria-label="本次拍摄预览"
                  />
                  {live && grid && (
                    <div className="camera-grid" aria-hidden="true" />
                  )}
                  {live && lens.focus && (
                    <span
                      key={`${lens.focus.x}-${lens.focus.y}`}
                      className="camera-focus"
                      style={{
                        left: `${(0.5 + (lens.focus.x - 0.5) * lens.crop) * 100}%`,
                        top: `${(0.5 + (lens.focus.y - 0.5) * lens.crop) * 100}%`,
                      }}
                    />
                  )}
                </div>
                {stage === "opening" && (
                  <span role="status">正在打开相机…</span>
                )}
                {live && (
                  <div
                    className="camera-zoom"
                    role="group"
                    aria-label="变焦倍率"
                  >
                    {!presets.includes(lens.zoom) && (
                      <output>{Number(lens.zoom.toFixed(1))}×</output>
                    )}
                    {presets.map((factor) => (
                      <button
                        type="button"
                        key={factor}
                        aria-label={`${factor} 倍`}
                        aria-pressed={lens.zoom === factor}
                        onClick={() => controls.current?.zoomTo(factor)}
                      >
                        {factor}
                        {lens.zoom === factor && "×"}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="delivery-camera-actions">
                {review ? (
                  <>
                    <button
                      type="button"
                      disabled={stage === "saving"}
                      onClick={open}
                    >
                      <RotateCcw size={19} />
                      重拍
                    </button>
                    <button
                      type="button"
                      disabled={stage === "saving"}
                      onClick={confirm}
                    >
                      <Check size={20} />
                      {stage === "saving" ? "保存中…" : "使用照片"}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="camera-shutter"
                    aria-label="拍摄"
                    disabled={!live || lens.busy}
                    onClick={capture}
                  />
                )}
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  );
}
