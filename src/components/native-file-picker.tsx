import type { ComponentPropsWithoutRef, ReactNode } from "react";

type NativeFilePickerProps = Pick<
  ComponentPropsWithoutRef<"label">,
  "onDragOver" | "onDragLeave" | "onDrop"
> & {
  accept: string;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  inputClassName?: string;
  label: string;
  multiple?: boolean;
  onFiles: (files: FileList) => void;
};

export function NativeFilePicker({
  accept,
  children,
  className = "",
  disabled,
  inputClassName,
  label,
  multiple,
  onFiles,
  ...dragHandlers
}: NativeFilePickerProps) {
  return (
    <label className={`native-file-picker ${className}`} {...dragHandlers}>
      {children}
      <input
        type="file"
        aria-label={label}
        className={inputClassName}
        accept={accept}
        disabled={disabled}
        multiple={multiple}
        onChange={(event) => {
          const input = event.currentTarget;
          try {
            if (input.files?.length) onFiles(input.files);
          } finally {
            input.value = "";
          }
        }}
      />
    </label>
  );
}
