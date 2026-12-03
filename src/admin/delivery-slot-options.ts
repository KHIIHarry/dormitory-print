import { slotCurrentlySelectable } from "../customer/checkout";
import type { Slot } from "../lib/types";
import { slotBlockParts } from "../v1/customer";

export function deliverySlotWindow(slot: Slot) {
  return slot.rescheduleWindow ?? slot;
}

export function deliverySlotStart(slot: Slot, useBatchWindow = true) {
  const window = useBatchWindow ? deliverySlotWindow(slot) : slot;
  return Date.parse(window.startsAt ?? `${window.date}T${window.start}+08:00`);
}

export function adminDeliverySlotSelectable(slot: Slot, now = Date.now()) {
  return (
    slot.enabled &&
    deliverySlotStart(slot, false) > now &&
    deliverySlotStart(slot) > now &&
    (slot.adminRescheduleSelectable ??
      (slotCurrentlySelectable(slot, now) ||
        slot.lateRescheduleSelectable === true))
  );
}

export function deliverySlotLabel(slot: Slot, useBatchWindow = true) {
  const window = useBatchWindow ? deliverySlotWindow(slot) : slot;
  const parts = slotBlockParts({
    date: window.date,
    start: window.start,
    end: window.end,
    startsAt: window.startsAt ?? undefined,
    endsAt: window.endsAt ?? undefined,
  });
  return [parts?.context, parts?.time, slot.name].filter(Boolean).join(" · ");
}

export function deliverySlotExpectedWindow(slot: Slot) {
  const { startsAt, endsAt } = deliverySlotWindow(slot);
  return startsAt && endsAt ? { startsAt, endsAt } : undefined;
}
