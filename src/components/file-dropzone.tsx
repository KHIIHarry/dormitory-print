import { useRef, useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import "./file-dropzone.css";

export function FileDropzone({
  label,
  accept,
  disabled,
  icon,
  title,
  hint,
  onFiles,
}: {
  label: string;
  accept: string;
  disabled?: boolean;
  icon: ReactNode;
  title: string;
  hint: string;
  onFiles: (files: FileList) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`file-dropzone${dragging && !disabled ? " dragging" : ""}`}
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = disabled ? "none" : "copy";
          setDragging(!disabled);
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (!disabled && event.dataTransfer.files.length)
            onFiles(event.dataTransfer.files);
        }}
      >
        <span className="file-dropzone-icon" aria-hidden="true">
          {icon}
        </span>
        <span className="file-dropzone-copy">
          <b>{title}</b>
          <small>{hint}</small>
        </span>
        <Upload size={17} aria-hidden="true" />
      </button>
      <input
        ref={input}
        hidden
        type="file"
        aria-label={label}
        accept={accept}
        disabled={disabled}
        onChange={(event) => {
          if (event.currentTarget.files?.length)
            onFiles(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
    </>
  );
}
