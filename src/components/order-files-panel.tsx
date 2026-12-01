import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { PrintFile } from "../lib/types";
import { DisclosureContent } from "./disclosure-content";
import { FileIcon, Panel } from "./ui";
import "./order-files-panel.css";

function updateStripEdges(strip: HTMLElement) {
  const limit = strip.scrollWidth - strip.clientWidth;
  const tabIndex = limit > 1 ? 0 : -1;
  if (strip.tabIndex !== tabIndex) strip.tabIndex = tabIndex;
  strip.dataset.fadeStart = String(strip.scrollLeft > 1);
  strip.dataset.fadeEnd = String(strip.scrollLeft < limit - 1);
}

export function OrderFilesPanel({
  title,
  action,
  files,
  children,
}: {
  title: string;
  action?: ReactNode;
  files: PrintFile[];
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const stripRef = useRef<HTMLUListElement>(null);
  const drag = useRef<{ pointerId: number; x: number; offset: number } | null>(
    null,
  );

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const observer = new ResizeObserver(() => updateStripEdges(strip));
    observer.observe(strip);
    updateStripEdges(strip);
    return () => observer.disconnect();
  }, [files.length]);

  return (
    <Panel className="order-files-panel" title={title} action={action}>
      {files.length > 0 && (
        <div className="order-files-summary">
          <ul
            className="order-file-strip"
            role="list"
            aria-label="文件类型，按订单顺序排列"
            tabIndex={-1}
            ref={stripRef}
            onScroll={(event) => updateStripEdges(event.currentTarget)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
                return;
              event.preventDefault();
              event.currentTarget.scrollBy({
                left: event.key === "ArrowLeft" ? -160 : 160,
              });
            }}
            onPointerDown={(event) => {
              const strip = event.currentTarget;
              if (
                event.pointerType !== "mouse" ||
                event.button !== 0 ||
                strip.scrollWidth <= strip.clientWidth
              )
                return;
              strip.focus({ preventScroll: true });
              strip.setPointerCapture(event.pointerId);
              strip.dataset.dragging = "true";
              drag.current = {
                pointerId: event.pointerId,
                x: event.clientX,
                offset: strip.scrollLeft,
              };
            }}
            onPointerMove={(event) => {
              if (drag.current?.pointerId === event.pointerId)
                event.currentTarget.scrollLeft =
                  drag.current.offset + drag.current.x - event.clientX;
            }}
            onLostPointerCapture={(event) => {
              if (drag.current?.pointerId !== event.pointerId) return;
              drag.current = null;
              delete event.currentTarget.dataset.dragging;
            }}
          >
            {files.map((file) => (
              <li key={file.id} title={file.name} aria-label={file.name}>
                <FileIcon
                  file={{
                    name: file.name,
                    kind: /\.(?:jpe?g|png|heic|webp)$/i.test(file.name)
                      ? "PHOTO"
                      : file.kind,
                    imageSource: file.imageSource,
                  }}
                />
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="order-files-toggle"
            aria-label={`${expanded ? "收起" : "展开"}${title}`}
            aria-expanded={expanded}
            aria-controls={contentId}
            onClick={() => setExpanded((open) => !open)}
          >
            <ChevronDown
              className="disclosure-chevron"
              size={20}
              aria-hidden="true"
            />
          </button>
        </div>
      )}
      <DisclosureContent
        id={contentId}
        expanded={expanded}
        className="order-files-details"
      >
        {children}
      </DisclosureContent>
    </Panel>
  );
}
