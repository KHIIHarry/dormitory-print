import { useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import { NativeFilePicker } from "./native-file-picker";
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
  const [dragging, setDragging] = useState(false);
  return (
    <NativeFilePicker
      className={`file-dropzone${dragging && !disabled ? " dragging" : ""}`}
      label={label}
      accept={accept}
      disabled={disabled}
      onFiles={onFiles}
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
    </NativeFilePicker>
  );
}
