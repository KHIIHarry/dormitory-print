import type { ReactNode } from "react";
import "./disclosure-content.css";

export function DisclosureContent({
  id,
  expanded,
  className = "",
  children,
}: {
  id: string;
  expanded: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      className={`disclosure-content ${className}`}
      data-expanded={expanded}
      aria-hidden={!expanded}
      inert={!expanded}
    >
      <div>{children}</div>
    </div>
  );
}
