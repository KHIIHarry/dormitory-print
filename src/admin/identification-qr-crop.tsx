import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Button, Modal, Notice } from "../components/ui";

type Crop = { x: number; y: number; size: number };
type Dimensions = { width: number; height: number };

function fitCrop(crop: Crop, image: Dimensions): Crop {
  return {
    ...crop,
    x: Math.round(Math.max(0, Math.min(crop.x, image.width - crop.size))),
    y: Math.round(Math.max(0, Math.min(crop.y, image.height - crop.size))),
  };
}

function cropPng(image: HTMLImageElement, crop: Crop): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = Math.min(crop.size, 1024);
  const context = canvas.getContext("2d");
  if (!context) return Promise.reject(new Error("无法裁剪图片，请重新选择"));
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = false;
  context.drawImage(
    image,
    crop.x,
    crop.y,
    crop.size,
    crop.size,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => {
      if (blob)
        resolve(new File([blob], "website-qr.png", { type: "image/png" }));
      else reject(new Error("无法生成裁剪图片，请重试"));
    }, "image/png"),
  );
}

export function IdentificationQrCrop({
  file,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  file: File;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (file: File) => Promise<void>;
}) {
  const [source, setSource] = useState("");
  const [selection, setSelection] = useState<{
    image: Dimensions;
    crop: Crop;
  }>();
  const [encoding, setEncoding] = useState(false);
  const [issue, setIssue] = useState("");
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const working = busy || encoding;
  const move = (crop: Crop) => {
    setSelection(
      (current) =>
        current && {
          ...current,
          crop: fitCrop(crop, current.image),
        },
    );
  };
  const point = (event: PointerEvent<HTMLDivElement>, image: Dimensions) => {
    const box = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) / box.width) * image.width,
      y: ((event.clientY - box.top) / box.height) * image.height,
    };
  };

  const upload = async () => {
    if (!selection || !imageRef.current || working) return;
    setIssue("");
    setEncoding(true);
    try {
      await onConfirm(await cropPng(imageRef.current, selection.crop));
    } catch (failure) {
      setIssue(
        failure instanceof Error ? failure.message : "二维码上传失败，请重试",
      );
    } finally {
      setEncoding(false);
    }
  };

  return (
    <Modal title="裁剪二维码" onClose={() => !working && onClose()}>
      <div className="identification-crop">
        <p id="identification-crop-help" className="muted">
          拖动方框或用方向键移动，保留二维码及四周白边。
        </p>
        <div
          className="identification-crop-stage"
          style={
            selection
              ? {
                  width: `min(100%, ${Math.min(440, (310 * selection.image.width) / selection.image.height)}px)`,
                }
              : undefined
          }
          onPointerDown={(event) => {
            if (!selection || working || event.button !== 0) return;
            const { crop, image } = selection;
            const at = point(event, image);
            const inside =
              at.x >= crop.x &&
              at.y >= crop.y &&
              at.x <= crop.x + crop.size &&
              at.y <= crop.y + crop.size;
            drag.current = inside
              ? { x: at.x - crop.x, y: at.y - crop.y }
              : { x: crop.size / 2, y: crop.size / 2 };
            move({
              ...crop,
              x: at.x - drag.current.x,
              y: at.y - drag.current.y,
            });
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!selection || !drag.current || working) return;
            const at = point(event, selection.image);
            move({
              ...selection.crop,
              x: at.x - drag.current.x,
              y: at.y - drag.current.y,
            });
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        >
          {source && (
            <img
              ref={imageRef}
              src={source}
              alt="待裁剪的二维码原图"
              draggable={false}
              onError={() => setIssue("无法读取图片，请重新选择")}
              onLoad={(event) => {
                const { naturalWidth: width, naturalHeight: height } =
                  event.currentTarget;
                const size = Math.min(width, height);
                setSelection({
                  image: { width, height },
                  crop: fitCrop(
                    {
                      x: (width - size) / 2,
                      y: (height - size) / 2,
                      size,
                    },
                    { width, height },
                  ),
                });
              }}
            />
          )}
          {selection && (
            <div
              className="identification-crop-frame"
              role="group"
              tabIndex={0}
              aria-label="二维码裁剪框"
              aria-describedby="identification-crop-help"
              style={{
                left: `${(100 * selection.crop.x) / selection.image.width}%`,
                top: `${(100 * selection.crop.y) / selection.image.height}%`,
                width: `${(100 * selection.crop.size) / selection.image.width}%`,
                height: `${(100 * selection.crop.size) / selection.image.height}%`,
              }}
              onKeyDown={(event) => {
                if (!event.key.startsWith("Arrow") || working) return;
                event.preventDefault();
                const { crop } = selection;
                const step = event.shiftKey ? 20 : 4;
                const dx =
                  event.key === "ArrowLeft"
                    ? -step
                    : event.key === "ArrowRight"
                      ? step
                      : 0;
                const dy =
                  event.key === "ArrowUp"
                    ? -step
                    : event.key === "ArrowDown"
                      ? step
                      : 0;
                move({ ...crop, x: crop.x + dx, y: crop.y + dy });
              }}
            />
          )}
        </div>
        {selection && (
          <label className="identification-crop-size">
            裁剪框大小
            <input
              type="range"
              min={Math.min(24, selection.image.width, selection.image.height)}
              max={Math.min(selection.image.width, selection.image.height)}
              value={selection.crop.size}
              disabled={working}
              onChange={(event) => {
                const { crop } = selection;
                const size = event.currentTarget.valueAsNumber;
                move({
                  x: crop.x + (crop.size - size) / 2,
                  y: crop.y + (crop.size - size) / 2,
                  size,
                });
              }}
            />
          </label>
        )}
        {(issue || error) && <Notice type="error">{issue || error}</Notice>}
        <div className="identification-crop-actions">
          <Button variant="secondary" onClick={onClose} disabled={working}>
            取消
          </Button>
          <Button
            onClick={upload}
            busy={working}
            disabled={!selection || working}
          >
            {working ? "正在上传…" : "上传裁剪图片"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
