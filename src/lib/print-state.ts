import type { Order } from "./types";

export function orderBadgeStatus({ status, packingStatus, files, actualStartedAt }: Order) {
  if (status !== "PENDING_PRINT") return status;
  if (files?.length && files.every((file) => file.printStatus === "CANCELLED"))
    return "FILES_CANCELLED";
  if (packingStatus === "READY") return "READY";
  if (
    files?.every((file) => file.printStatus === "COMPLETED" || file.printStatus === "CANCELLED") &&
    files.some((file) => file.bindingStatus === "READY")
  ) return "READY_FOR_BINDING";
  return actualStartedAt ? "PRINTING" : status;
}

export function taskStatus(
  file: { printStatus: string; taskResults?: Record<string, string> },
  id: string,
) {
  return file.taskResults
    ? file.taskResults[id] || "PENDING"
    : file.printStatus;
}
export function aggregatePrintStatus(
  ids: string[],
  results: Record<string, string>,
) {
  const states = ids.map((id) => results[id] || "PENDING");
  if (states.length && states.every((s) => s === "CANCELLED")) return "CANCELLED";
  return states.length && states.every((s) => s === "COMPLETED")
    ? "COMPLETED"
    : states.includes("ATTEMPTED")
      ? "ATTEMPTED"
      : states.includes("EXCEPTION")
        ? "EXCEPTION"
        : "PENDING";
}
