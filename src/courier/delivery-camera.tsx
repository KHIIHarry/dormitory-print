import { useEffect, useRef, useState } from "react";
import { Camera, Check, RotateCcw } from "lucide-react";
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
  const shotTime = useRef(0);
  const session = useRef<AbortController | null>(null);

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
    if (!window.isSecureContext)
      return fail("请使用 HTTPS 安全网址打开配送页，再现场拍照。");
    if (!navigator.mediaDevices?.getUserMedia)
      return fail("当前浏览器无法调用相机，请用手机系统浏览器打开此页。");

    const controller = new AbortController();
    session.current = controller;
    const { signal } = controller;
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
    const context = frame?.getContext("2d");
    const track = stream?.getVideoTracks()[0];
    if (
      !source ||
      !frame ||
      !context ||
      source.readyState < 2 ||
      source.paused ||
      !source.videoWidth ||
      !source.videoHeight ||
      track?.readyState !== "live" ||
      track.muted
    )
      return fail("相机画面已中断，请重新拍摄。");
    const scale = Math.min(
      1,
      1920 / Math.max(source.videoWidth, source.videoHeight),
    );
    frame.width = Math.round(source.videoWidth * scale);
    frame.height = Math.round(source.videoHeight * scale);
    try {
      context.drawImage(source, 0, 0, frame.width, frame.height);
      shotTime.current = Date.now();
      session.current?.abort();
      setStream(null);
      setStage("review");
    } catch {
      fail("未能拍摄照片，请重新拍摄。");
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
          new File([blob], `delivery-${lastModified}.jpg`, { type: blob.type, lastModified }),
        );
      },
      "image/jpeg",
      0.9,
    );
  }

  const review = stage === "review" || stage === "saving";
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
        <Modal title="现场拍照" className="delivery-camera" onClose={close}>
          {stage === "error" ? (
            <>
              <Notice type="error">{error}</Notice>
              <Button type="button" className="full" onClick={open}>
                重新打开相机
              </Button>
            </>
          ) : (
            <>
              <div className="delivery-viewfinder">
                {!review && (
                  <video
                    ref={video}
                    aria-label="相机实时画面"
                    muted
                    playsInline
                  />
                )}
                <canvas
                  ref={canvas}
                  hidden={!review}
                  aria-label="本次拍摄预览"
                />
                {stage === "opening" && (
                  <span role="status">正在打开相机…</span>
                )}
              </div>
              <div className="delivery-camera-actions">
                {review ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={stage === "saving"}
                      onClick={open}
                    >
                      <RotateCcw size={18} aria-hidden="true" />
                      重拍
                    </Button>
                    <Button
                      type="button"
                      busy={stage === "saving"}
                      onClick={confirm}
                    >
                      <Check size={18} aria-hidden="true" />
                      使用照片
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    disabled={stage !== "live"}
                    onClick={capture}
                  >
                    <Camera size={20} aria-hidden="true" />
                    拍摄
                  </Button>
                )}
              </div>
            </>
          )}
        </Modal>
      )}
    </>
  );
}
