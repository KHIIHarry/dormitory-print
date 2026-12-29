import { orderBadgeStatus } from "../lib/print-state";
import { hasCourierRole } from "../lib/staff-roles";
import { compareDeliveryBatches, compareDeliveryOrders } from "../lib/work-queue";
import { OrderPickupCode, adminPickupOf } from "./order-pickup-code";
import { formatDisplayTime } from "../lib/display-format";
import { slotBlockParts } from "../v1/customer";
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  Check,
  ChevronRight,
  Clock,
  MapPin,
  Plus,
  Search,
  Send,
  Truck,
  Users,
} from "lucide-react";
import { ADMIN, DEMO, useStore } from "../lib/store";
import { mutation } from "../lib/api";
import {
  hasWageBlocker,
  trashBlockers,
  type TrashBlocker,
} from "../lib/trash-blockers";
import { getIdentityGeneration, growthRequest } from "../growth/client";
import { NumberInput } from "../components/number-input";
import { campusOfOrder, campusesOfBatch, slotsForCampus } from "../lib/campus";
import { CampusFilter, CampusTag, orderCampusId } from "./campus-filter";
import { OrderSlotChangeDialog } from "./order-slot-change";
import {
  adminDeliverySlotSelectable,
  deliverySlotExpectedWindow,
  deliverySlotLabel,
  deliverySlotStart,
  deliverySlotWindow,
} from "./delivery-slot-options";
import { SlotImportButton } from "./slot-import";
import {
  SlotDateFilter,
  SlotDateSummary,
  useSlotDateFilter,
} from "./slot-date-filter";
import { batchPrimaryAction, canStartBatch } from "../lib/domain";
import type { Batch, Campus, DataState, Order, Slot } from "../lib/types";
import {
  eligibleCouriers,
  type AdminOrderView,
  type CourierDirectoryRow,
} from "../v1/admin-api";
import {
  Badge,
  Button,
  Empty,
  Field,
  Modal,
  Notice,
  PageHeading,
  Panel,
} from "../components/ui";
type CourierCatalogResult = {
  items?: CourierDirectoryRow[];
  staff?: CourierDirectoryRow[];
};

/**
 * Dispatch only needs the minimal delivery-specific catalog.  Reading the
 * private `/admin/staff` directory here both required staff.manage and leaked
 * internal employee names; the public catalog resolves the customer nickname
 * instead.
 */
const COURIER_CATALOG_PATH = "/admin/couriers";

function useCourierCatalog() {
  const [rows, setRows] = useState<CourierDirectoryRow[]>([]);
  const [loading, setLoading] = useState(!DEMO);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    if (DEMO) {
      setRows([]);
      setError("");
      setLoading(false);
      return () => {
        active = false;
      };
    }
    setLoading(true);
    setError("");
    growthRequest<CourierCatalogResult>(COURIER_CATALOG_PATH)
      .then((result) => {
        if (active) setRows(result.items || result.staff || []);
      })
      .catch((cause) => {
        if (!active) return;
        const status = (cause as { status?: number }).status;
        setError(
          status === 403
            ? "当前账号无权读取配送员目录，请联系权限管理员。"
            : (cause as { message?: string }).message ||
                "配送员目录加载失败，请重试。",
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  return { options: eligibleCouriers(rows), loading, error };
}

export function Batches() {
  const { data } = useStore();
  const [status, setStatus] = useState("");
  const [campus, setCampus] = useState("");
  const batchCampuses = (batch: Batch) =>
    campusesOfBatch(data.campuses, data.buildings, data.orders, batch);
  const dispatchBatches = data.batches.filter(
    (batch) =>
      batch.source !== "AUTO" ||
      !batch.isRegular ||
      batch.status !== "PLANNED" ||
      batch.orderIds.length > 0,
  );
  const filterCampuses = [...(data.campuses || [])];
  for (const batch of data.batches) {
    if (
      batch.campusId &&
      !filterCampuses.some((c) => c.id === batch.campusId)
    ) {
      filterCampuses.push({
        id: batch.campusId,
        name: batch.campusName || batch.campusId,
        themeColor: "#888",
        selectionEnabled: false,
        sortOrder: 0,
        mapVersion: 0,
        items: [],
      });
    }
  }
  const memberCampusIds = (batch: Batch) =>
    new Set(
      data.orders
        .filter((o) => batch.orderIds.includes(o.id))
        .map((o) => orderCampusId(data.buildings || [], o as any))
        .filter(Boolean),
    );
  const hasMixedCampus = (batch: Batch) => {
    const ids = memberCampusIds(batch);
    return (
      ids.size > 1 ||
      (!!batch.campusId && [...ids].some((id) => id !== batch.campusId))
    );
  };
  const visibleBatches = dispatchBatches.filter(
    (batch) =>
      (!status || batch.status === status) &&
      (!campus ||
        (batch.campusId
          ? batch.campusId === campus
          : batchCampuses(batch).some((item) => item.id === campus))),
  ).sort(compareDeliveryBatches(data.orders));
  return (
    <>
      <PageHeading
        title="配送调度"
        description="订单确认收款后自动归入配送批次，全部装袋后即可开始配送。"
        action={
          <Link className="btn secondary" to={`${ADMIN}/slots`}>
            <Clock size={16} />
            管理配送时段
          </Link>
        }
      />
      <div className="production-stats">
        {[
          ["今日批次", visibleBatches.length],
          [
            "规划中",
            visibleBatches.filter((b) => b.status === "PLANNED").length,
          ],
          [
            "已延期",
            visibleBatches.filter((b) => b.status === "POSTPONED").length,
          ],
          [
            "配送中",
            visibleBatches.filter((b) => b.status === "DELIVERING").length,
          ],
          [
            "已完成",
            visibleBatches.filter((b) => b.status === "COMPLETED").length,
          ],
        ].map(([l, n]) => (
          <div key={l}>
            <span>{l}</span>
            <strong>{n}</strong>
          </div>
        ))}
      </div>
      {!!filterCampuses.length && (
        <Panel className="filter-panel">
          <div className="filter-row">
            <CampusFilter
              campuses={filterCampuses}
              value={campus}
              onChange={setCampus}
            />
            <span className="muted">
              配送批次只能安排同一校区的订单，跨校区订单不会被加入批次。
            </span>
          </div>
        </Panel>
      )}
      <div className="tabs">
        {[
          ["", "全部批次"],
          ["PLANNED", "规划中"],
          ["PUBLISHED", "已发布"],
          ["POSTPONED", "已延期"],
          ["DELIVERING", "配送中"],
          ["COMPLETED", "已完成"],
          ["CANCELLED", "已取消"],
        ].map(([v, l]) => (
          <button
            key={v}
            className={status === v ? "active" : ""}
            onClick={() => setStatus(v)}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="batch-grid">
        {visibleBatches.map((b) => {
          const extra = b as Batch & Record<string, any>;
          const ready =
            extra.preparedCount ??
            b.orderIds.filter(
              (id) =>
                data.orders.find((o) => o.id === id)?.packingStatus ===
                "PACKED",
            ).length;
          return (
            <Link
              className="panel batch-card"
              to={`${ADMIN}/batches/${b.id}`}
              key={b.id}
            >
              <div className="batch-card-top">
                <span className="batch-icon">
                  <Truck size={24} />
                </span>
                <Badge status={b.status} />
                {b.isRegular && <span className="badge">自动归集</span>}
                {extra.sealedAt && <span className="badge">已封批</span>}
              </div>
              <h2>{b.name}</h2>
              {b.status === "PLANNED" && b.autoPublishBlockedReason && (
                <p className="muted">
                  自动发布未完成。{b.autoPublishBlockedReason}
                </p>
              )}
              <div className="batch-campus">
                {batchCampuses(b).length ? (
                  batchCampuses(b).map((item) => (
                    <CampusTag key={item.id} campus={item} />
                  ))
                ) : extra.campusName ? (
                  <span>{extra.campusName}</span>
                ) : (
                  <span className="muted">校区待定</span>
                )}
                {hasMixedCampus(b) && (
                  <span className="red-text">跨校区，请拆分后再配送</span>
                )}
              </div>
              <p>
                <CalendarDays size={15} />
                {b.date} <span>{b.time}</span>
              </p>
              <p>
                <Users size={15} />
                {(b as Batch & { courierName?: string }).courierName ||
                  data.staff.find((s) => s.id === b.courierId)?.name ||
                  "未分配配送员（发布前指派）"}
              </p>
              <div className="batch-count">
                <div>
                  <strong>{b.orderIds.length}</strong>
                  <span>规划订单</span>
                </div>
                <div>
                  <strong>{ready}</strong>
                  <span>准备完成</span>
                </div>
                {typeof extra.unpreparedCount === "number" && (
                  <div>
                    <strong>{extra.unpreparedCount}</strong>
                    <span>仍待准备</span>
                  </div>
                )}
                <ArrowRight size={19} />
              </div>
            </Link>
          );
        })}
      </div>
      {!visibleBatches.length && (
        <Panel>
          <Empty
            title={
              dispatchBatches.length ? "该校区暂无配送批次" : "还没有配送批次"
            }
            text={
              dispatchBatches.length
                ? "切换校区或清除筛选查看其他批次。"
                : "订单确认收款后会自动生成配送批次。"
            }
          />
        </Panel>
      )}
    </>
  );
}
function batchStart(batch: Batch) {
  const start = batch.time.match(/^\d{2}:\d{2}/)?.[0];
  return Date.parse(batch.startsAt ?? `${batch.date}T${start}+08:00`);
}

function batchTimeInputs(time: string) {
  const [start = "", end = ""] = time.match(/\d{2}:\d{2}/g) ?? [];
  return { start, end };
}

function BatchForm({ onClose, batch }: { onClose: () => void; batch: Batch }) {
  const { data, act, toast, pendingActions } = useStore();
  const catalog = useCourierCatalog();
  const courierOptions = DEMO
    ? data.staff.filter((s) => s.enabled && hasCourierRole(s))
    : catalog.options;
  const [name, setName] = useState(batch.name);
  const [date, setDate] = useState(batch.date);
  const [hours, setHours] = useState(() => batchTimeInputs(batch.time));
  const originalHours = batchTimeInputs(batch.time);
  const time = `${hours.start} – ${hours.end}`;
  const [courier, setCourier] = useState(batch.courierId || "");
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState("");
  const [timeError, setTimeError] = useState("");
  const nameChanged = name !== batch.name;
  const windowChanged =
    date !== batch.date ||
    hours.start !== originalHours.start ||
    hours.end !== originalHours.end;
  const canAssignFirst =
    !batch.courierId &&
    (batch.allowedActions?.includes("ASSIGN_COURIER") ||
      (DEMO && batch.status === "PLANNED"));
  const assignmentOnly = canAssignFirst && !nameChanged && !windowChanged;
  const path = `/admin/batches/${batch.id}`;
  return (
    <Modal title="编辑配送批次" onClose={onClose}>
      <Field label="批次名称">
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Field label="配送日期">
        <input
          type="date"
          value={date}
          onChange={(event) => setDate(event.target.value)}
        />
      </Field>
      <DeliveryTimeInputs
        value={hours}
        onChange={(value) => {
          setHours(value);
          setTimeError("");
        }}
        error={timeError}
      />
      <Field label="配送员">
        <select
          value={courier}
          onChange={(e) => setCourier(e.target.value)}
          disabled={catalog.loading}
        >
          <option value="">
            {catalog.loading ? "正在加载配送员..." : "请选择配送员"}
          </option>
          {courierOptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}（{s.role === "ADMIN" ? "管理员" : "配送员"}）
            </option>
          ))}
        </select>
      </Field>
      {!DEMO && catalog.error && <Notice type="error">{catalog.error}</Notice>}
      {!DEMO &&
        !catalog.loading &&
        !catalog.error &&
        !catalog.options.length && (
          <Notice>
            没有可指派的配送员。请选择启用且未强制改密的配送员，或具备配送权限的管理员。
          </Notice>
        )}
      {!assignmentOnly && (
        <Field label="修改原因" error={reasonError}>
          <textarea
            value={reason}
            maxLength={2000}
            onChange={(e) => {
              setReason(e.target.value);
              setReasonError("");
            }}
          />
        </Field>
      )}
      <Button
        className="full"
        busy={pendingActions[path]}
        onClick={async () => {
          if (!name.trim() || !courier) {
            toast("请填写批次名称并选择配送员", "warning");
            return;
          }
          if (
            windowChanged &&
            (!date || !hours.start || !hours.end || hours.end <= hours.start)
          ) {
            setTimeError("请填写日期，结束时间须晚于开始时间");
            return;
          }
          if (!assignmentOnly && !reason.trim()) {
            setReasonError("请填写修改原因");
            return;
          }
          if (
            await act(
              path,
              {
                ...(nameChanged ? { name } : {}),
                ...(windowChanged ? { date, time } : {}),
                courierId: courier,
                expectedVersion: batch.version,
                ...(!assignmentOnly ? { reason: reason.trim() } : {}),
              },
              (s) => ({
                ...s,
                batches: s.batches.map((b) =>
                  b.id === batch.id
                    ? {
                        ...b,
                        name,
                        date,
                        time: windowChanged ? time : b.time,
                        courierId: courier,
                        version: b.version + 1,
                      }
                    : b,
                ),
              }),
              "PATCH",
            )
          ) {
            toast(assignmentOnly ? "已指派配送员" : "批次信息已更新");
            onClose();
          }
        }}
      >
        {assignmentOnly ? "指派配送员" : "保存批次信息"}
      </Button>
    </Modal>
  );
}

function DeliveryTimeInputs({
  value,
  onChange,
  error,
}: {
  value: { start: string; end: string };
  onChange: (value: { start: string; end: string }) => void;
  error?: string;
}) {
  return (
    <div className="form-grid delivery-time-fields">
      <Field label="开始时间">
        <input
          type="time"
          value={value.start}
          onChange={(event) =>
            onChange({ ...value, start: event.target.value })
          }
        />
      </Field>
      <Field label="结束时间" error={error}>
        <input
          type="time"
          value={value.end}
          onChange={(event) => onChange({ ...value, end: event.target.value })}
        />
      </Field>
    </div>
  );
}

function WithdrawPublication({
  batch,
  onClose,
}: {
  batch: Batch;
  onClose: () => void;
}) {
  const { act, toast, pendingActions } = useStore();
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [issue, setIssue] = useState("");
  const started = batch.status === "DELIVERING";
  const path = `/admin/batches/${batch.id}/withdraw-publication`;
  return (
    <Modal title="撤回发布" onClose={onClose}>
      <Notice type="warning">
        撤回后，配送员需停止本批次配送。名单和配送员会保留，重新配送时请手动发布。
        {started && "请先联系配送员停止交付。"}
      </Notice>
      {started && (
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          我已确认所有资料尚未交给客户
        </label>
      )}
      <Field label="撤回原因（选填）">
        <textarea
          value={reason}
          maxLength={300}
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
      {issue && (
        <Notice type="error" reveal>
          <span role="alert">{issue}</span>
        </Notice>
      )}
      <Button
        className="full"
        variant="danger"
        busy={pendingActions[path]}
        disabled={started && !confirmed}
        onClick={async () => {
          setIssue("");
          const ok = await act(
            path,
            {
              expectedVersion: batch.version,
              confirmNoHandover: confirmed,
              reason: reason.trim(),
            },
            (state) => state,
            "POST",
            undefined,
            (error) =>
              setIssue(
                error instanceof Error
                  ? error.message
                  : "撤回失败，请刷新后重试",
              ),
          );
          if (ok) {
            toast("已撤回发布");
            onClose();
          }
        }}
      >
        确认撤回
      </Button>
    </Modal>
  );
}

async function loadBatchMembers(batchId: string, signal: AbortSignal) {
  const orders: Order[] = [];
  const seenCursors = new Set<string>();
  const params = new URLSearchParams({ batch: batchId, limit: "100" });
  for (;;) {
    const { items, nextCursor } = await growthRequest<{ items: Order[]; nextCursor?: string }>(
      `/admin/orders?${params}`,
      { signal },
    );
    orders.push(...items);
    if (!nextCursor || seenCursors.has(nextCursor)) return orders;
    seenCursors.add(nextCursor);
    params.set("cursor", nextCursor);
  }
}

export function BatchDetail() {
  const { id } = useParams();
  const { data, act, toast, pendingActions, resources, refresh } = useStore();
  const batch = data.batches.find((b) => b.id === id);
  const loadedOrders = new Map(data.orders.map((order) => [order.id, order]));
  const missingOrderIds = batch?.orderIds.filter((orderId) => !loadedOrders.has(orderId)) ?? [];
  const batchMembers = useQuery({
    queryKey: ["dispatch-members", getIdentityGeneration(), id, batch?.version, missingOrderIds],
    queryFn: ({ signal }) => loadBatchMembers(id!, signal),
    enabled: !DEMO && !!id && missingOrderIds.length > 0 && !resources?.orders?.loading,
  });
  for (const order of batchMembers.data ?? []) {
    if (!loadedOrders.has(order.id)) loadedOrders.set(order.id, order);
  }
  const [edit, setEdit] = useState(false);
  const [withdrawal, setWithdrawal] = useState<Batch | null>(null);
  const [mode, setMode] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [target, setTarget] = useState("");
  const [confirmedTransferScope, setConfirmedTransferScope] = useState("");
  const [candidateCampus, setCandidateCampus] = useState("");
  const [hours, setHours] = useState({ start: "", end: "" });
  const [timeError, setTimeError] = useState("");
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<{
    id: string;
    blockers: string[];
    transferOrderIds?: string[];
  } | null>(null);
  const [commitBlockers, setCommitBlockers] = useState<TrashBlocker[]>([]);
  const [targetClock, setTargetClock] = useState(Date.now);
  const [previewing, setPreviewing] = useState(false);
  const slotsStatus = resources?.slots;
  const date = batch?.date ?? "";
  const time = `${hours.start} – ${hours.end}`;
  const batchCampusId = batch?.campusId || "";
  const sameCampusSlots = slotsForCampus(data.slots, batchCampusId);
  const transferSlots =
    mode === "TRANSFER" && batchCampusId
      ? sameCampusSlots.filter(
          (slot) =>
            slot.id !== batch?.slotId &&
            adminDeliverySlotSelectable(slot, targetClock),
        )
      : [];
  const existingTargets =
    ["TRANSFER", "MERGE"].includes(mode) && batchCampusId
      ? data.batches
          .filter(
            (candidate) =>
              candidate.id !== id &&
              candidate.campusId === batchCampusId &&
              ["PLANNED", "PUBLISHED", "POSTPONED"].includes(
                candidate.status,
              ) &&
              (candidate.status !== "PUBLISHED" ||
                Boolean(candidate.courierId)) &&
              batchStart(candidate) > targetClock &&
              (mode !== "MERGE" ||
                (candidate.date === batch?.date &&
                  (candidate.slotId && batch.slotId
                    ? candidate.slotId === batch.slotId
                    : candidate.time === batch.time) &&
                  Boolean(candidate.courierId))),
          )
          .sort((first, second) => batchStart(first) - batchStart(second))
      : [];
  const nextTargetStart = Math.min(
    ...transferSlots.map((slot) =>
      Math.min(deliverySlotStart(slot), deliverySlotStart(slot, false)),
    ),
    ...existingTargets.map(batchStart),
  );
  useEffect(() => {
    if (!Number.isFinite(nextTargetStart)) return;
    const delay = Math.min(
      Math.max(0, nextTargetStart - Date.now()),
      2 ** 31 - 1,
    );
    const timer = window.setTimeout(() => setTargetClock(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextTargetStart, targetClock]);

  const targetSlot = transferSlots.find((item) => target === `slot:${item.id}`);
  const targetBatch = existingTargets.find((item) => item.id === target);
  const transferWindow = targetSlot
    ? deliverySlotWindow(targetSlot)
    : targetBatch;
  const transferDate = mode === "TRANSFER" ? transferWindow?.date : undefined;
  const targetLabel = targetSlot
    ? deliverySlotLabel(targetSlot)
    : targetBatch &&
      `${targetBatch.name} · ${targetBatch.date} · ${targetBatch.time}`;
  const newBatchNeeded = targetSlot && !targetSlot.rescheduleWindow;
  const hasTargets = existingTargets.length > 0 || transferSlots.length > 0;
  const canContinue = !["TRANSFER", "MERGE"].includes(mode) || hasTargets;
  const scopeSignature = JSON.stringify({
    mode,
    id,
    selected,
    target,
    campus: batch?.campusId,
    members: batch?.orderIds,
    version: batch?.version,
    targetBatch,
    targetSlot,
  });
  const customerConfirmed =
    !!transferDate && confirmedTransferScope === scopeSignature;
  const requestScope = JSON.stringify({
    scopeSignature,
    date,
    time,
    reason,
    customerConfirmed,
  });
  const scopeRef = useRef(requestScope);
  scopeRef.current = requestScope;
  useEffect(() => {
    setPreview(null);
    setCommitBlockers([]);
  }, [scopeSignature]);
  useEffect(() => {
    const source = data.batches.find((item) => item.id === id);
    if (!source) return;
    if (mode === "MERGE") {
      setSelected((current) =>
        JSON.stringify(current) === JSON.stringify(source.orderIds)
          ? current
          : [...source.orderIds],
      );
      return;
    }
    if (!["ADD", "REMOVE", "TRANSFER", "SPLIT"].includes(mode)) return;
    setSelected((current) => {
      const next = current.filter((orderId) => {
        if (mode !== "ADD") return source.orderIds.includes(orderId);
        const order = data.orders.find((item) => item.id === orderId);
        return (
          !!source.campusId &&
          !!order &&
          !order.batchId &&
          !["CANCELLED", "DELIVERED", "DELIVERING"].includes(order.status) &&
          orderCampusId(data.buildings || [], order as any) === source.campusId
        );
      });
      return next.length === current.length ? current : next;
    });
  }, [data.batches, data.orders, data.buildings, id, mode]);
  if (!batch) return <Empty title="配送批次不存在" />;
  const changesDeliveryDate = !!transferDate && transferDate !== batch.date;
  const reschedulePresets =
    mode === "RESCHEDULE" && batchCampusId
      ? sameCampusSlots.filter(
          (slot) =>
            slot.enabled &&
            slot.date === date &&
            deliverySlotStart(slot, false) > targetClock,
        )
      : [];
  const orders = Array.from(loadedOrders.values())
    .filter((order) => batch.orderIds.includes(order.id))
    .sort(compareDeliveryOrders);
  const batchCampusList = campusesOfBatch(
    data.campuses,
    data.buildings,
    data.orders,
    batch,
  );
  const memberCampusIds = new Set(
    orders
      .map((order) => orderCampusId(data.buildings || [], order as any))
      .filter(Boolean),
  );
  const mixedCampus =
    memberCampusIds.size > 1 ||
    (!!batchCampusId &&
      [...memberCampusIds].some((value) => value !== batchCampusId));
  const canStart = orders.length === batch.orderIds.length && canStartBatch(orders) && !mixedCampus;
  const candidates =
    mode === "ADD"
      ? data.orders.filter((o) => {
          if (o.batchId) return false;
          if (["CANCELLED", "DELIVERED", "DELIVERING"].includes(o.status)) {
            return false;
          }
          const orderCampus = orderCampusId(data.buildings || [], o as any);
          if (!batchCampusId || orderCampus !== batchCampusId) return false;
          if (candidateCampus && orderCampus !== candidateCampus) return false;
          return true;
        })
      : orders;
  const labels: Record<string, string> = {
    ADD: "添加订单",
    REMOVE: "移出订单",
    TRANSFER: "转移订单",
    SPLIT: "拆分批次",
    MERGE: "合并批次",
    RESCHEDULE: "调整配送时间",
    CANCEL: "取消本次配送",
    DELETE: "删除批次",
    PUBLISH: "发布配送计划",
    START: "开始配送",
  };
  const begin = (m: string, preselected?: string[]) => {
    setMode(m);
    setSelected(preselected ?? (m === "MERGE" ? batch.orderIds : []));
    setHours(batchTimeInputs(batch.time));
    setTimeError("");
    setTargetClock(Date.now());
    setCandidateCampus(m === "ADD" ? batchCampusId : "");
    setPreview(null);
    setCommitBlockers([]);
    setReason("");
    setTarget("");
    setConfirmedTransferScope("");
  };
  const getPreview = async () => {
    if (
      ["ADD", "REMOVE", "TRANSFER", "SPLIT"].includes(mode) &&
      !selected.length
    ) {
      toast("请先选择订单", "warning");
      return;
    }
    const now = Date.now();
    if (["TRANSFER", "MERGE"].includes(mode) && !(targetSlot || targetBatch)) {
      toast("请选择可接收订单的目标", "warning");
      return;
    }
    if (
      (targetSlot && !adminDeliverySlotSelectable(targetSlot, now)) ||
      (targetBatch && batchStart(targetBatch) <= now)
    ) {
      setTargetClock(now);
      toast("所选配送时段已开始，请重新选择", "warning");
      return;
    }
    if (changesDeliveryDate && !customerConfirmed) return;
    if (
      ["RESCHEDULE", "CANCEL", "DELETE", "TRANSFER", "SPLIT", "MERGE"].includes(
        mode,
      ) &&
      !reason.trim()
    ) {
      toast("请填写操作原因", "warning");
      return;
    }
    if (
      mode === "RESCHEDULE" &&
      (!hours.start || !hours.end || hours.end <= hours.start)
    ) {
      setTimeError("结束时间须晚于开始时间");
      return;
    }
    let blockers: string[] = [];
    if (mode === "ADD" && selected.length) {
      const selectedCampuses = new Set(
        selected
          .map((oid) => {
            const order = data.orders.find((row) => row.id === oid);
            return campusOfOrder(data.campuses, data.buildings, order)?.id;
          })
          .filter(Boolean),
      );
      if (selectedCampuses.size > 1) {
        toast("一个批次只能包含同一校区的订单，请先按校区分批", "warning");
        return;
      }
      if (
        batchCampusId &&
        selectedCampuses.size === 1 &&
        !selectedCampuses.has(batchCampusId)
      ) {
        toast("所选订单不属于本批次校区，请切换到对应校区", "warning");
        return;
      }
    }
    if (mode === "START" && mixedCampus) {
      blockers.push("批次包含多个校区的订单，请先拆分为单校区批次再开始配送");
    }
    if (mode === "START" && !canStart)
      blockers = blockers.concat(
        orders
          .filter((o) => o.packingStatus !== "PACKED" || o.addressReview)
          .map(
            (o) =>
              `${o.pickupCode}：${o.packingStatus !== "PACKED" ? "尚未完成装袋" : "地址尚待复核"}`,
          ),
      );
    if (mode === "DELETE" && batch.status === "DELIVERING")
      blockers.push("配送中批次不能直接删除，请先处理实际配送执行");
    if (!DEMO) {
      if (previewing) return;
      setPreviewing(true);
      try {
        const requestedScope = scopeRef.current;
        const plan = await mutation<{
          planId: string;
          blockers: {
            message: string;
            code: string;
            relatedId?: string | null;
          }[];
        }>("/admin/batch-operations/preview", {
          action: mode,
          orderIds: selected,
          sourceBatchIds: [id],
          targetBatchId: targetBatch?.id,
          versions: {
            [id!]: batch.version,
            ...(targetBatch ? { [targetBatch.id]: targetBatch.version } : {}),
          },
          payload: {
            ...(mode === "RESCHEDULE" ? { date, time } : {}),
            reason: reason.trim(),
            ...(targetSlot
              ? {
                  targetSlotId: targetSlot.id,
                  expectedWindow: deliverySlotExpectedWindow(targetSlot),
                }
              : {}),
            ...(customerConfirmed ? { customerConfirmed } : {}),
          },
        });
        if (scopeRef.current !== requestedScope) {
          toast("批次范围已变化，请重新预览", "warning");
          return;
        }
        const pickupById = new Map(
          orders.map((order) => [order.id, order.pickupCode]),
        );
        const blockerGroups = new Map<string, Set<string>>();
        const transferOrderIds = new Set<string>();
        for (const blocker of plan.blockers) {
          const related = blocker.relatedId;
          const pickup = related ? pickupById.get(related) : undefined;
          const codes = blockerGroups.get(blocker.message) ?? new Set<string>();
          if (pickup) codes.add(pickup);
          blockerGroups.set(blocker.message, codes);
          if (related && pickup && blocker.code === "DESTINATION_REQUIRED")
            transferOrderIds.add(related);
        }
        setPreview({
          id: plan.planId,
          blockers: [...blockerGroups].map(([message, codes]) =>
            codes.size ? `${message}（${[...codes].join("、")}）` : message,
          ),
          transferOrderIds: [...transferOrderIds],
        });
        return;
      } catch (e) {
        toast((e as Error).message, "error");
      } finally {
        setPreviewing(false);
      }
      return;
    }
    setPreview({ id: crypto.randomUUID(), blockers });
  };
  const apply = (s: DataState): DataState => {
    let batches = s.batches.map((b) => ({ ...b, orderIds: [...b.orderIds] }));
    let nextOrders = s.orders.map((o) => ({ ...o }));
    const source = batches.find((b) => b.id === id)!;
    if (mode === "ADD") {
      source.orderIds.push(...selected);
      nextOrders = nextOrders.map((o) =>
        selected.includes(o.id) ? { ...o, batchId: id } : o,
      );
    }
    if (["REMOVE", "TRANSFER", "SPLIT"].includes(mode)) {
      source.orderIds = source.orderIds.filter((x) => !selected.includes(x));
      if (mode === "REMOVE")
        nextOrders = nextOrders.map((o) =>
          selected.includes(o.id) ? { ...o, batchId: undefined } : o,
        );
      else {
        const targetId =
          mode === "SPLIT" || targetSlot ? crypto.randomUUID() : target;
        if (mode === "SPLIT")
          batches.push({
            ...source,
            id: targetId,
            name: `${source.name} · 拆分`,
            orderIds: selected,
            version: 1,
          });
        else if (targetSlot) {
          const window = deliverySlotWindow(targetSlot);
          batches.push({
            id: targetId,
            name: targetSlot.name,
            status: "PLANNED",
            source: "AUTO",
            isRegular: true,
            date: window.date,
            time: `${window.start} – ${window.end}`,
            campusId: targetSlot.campusId,
            slotId: targetSlot.id,
            orderIds: selected,
            courierId: "",
            version: 1,
          });
        } else
          batches = batches.map((b) =>
            b.id === targetId
              ? { ...b, orderIds: [...b.orderIds, ...selected] }
              : b,
          );
        nextOrders = nextOrders.map((o) =>
          selected.includes(o.id) ? { ...o, batchId: targetId } : o,
        );
      }
    }
    if (mode === "MERGE") {
      batches = batches.map((b) =>
        b.id === target
          ? { ...b, orderIds: [...b.orderIds, ...source.orderIds] }
          : b,
      );
      nextOrders = nextOrders.map((o) =>
        source.orderIds.includes(o.id) ? { ...o, batchId: target } : o,
      );
      source.orderIds = [];
      source.status = "CANCELLED";
    }
    if (mode === "RESCHEDULE") {
      source.date = date;
      source.time = time;
      source.reason = reason;
      source.status = "POSTPONED";
    }
    if (mode === "CANCEL") {
      source.status = "CANCELLED";
      source.reason = reason;
    }
    if (mode === "PUBLISH") source.status = "PUBLISHED";
    if (mode === "START") {
      source.status = "DELIVERING";
      nextOrders = nextOrders.map((o) =>
        source.orderIds.includes(o.id) ? { ...o, status: "DELIVERING" } : o,
      );
    }
    if (mode === "DELETE") {
      batches = batches.filter((b) => b.id !== id);
      nextOrders = nextOrders.map((o) =>
        o.batchId === id ? { ...o, batchId: undefined } : o,
      );
      return {
        ...s,
        batches,
        orders: nextOrders,
        trash: [
          ...s.trash,
          {
            id: source.id,
            batchSnapshot: { ...source },
            name: source.name,
            type: "配送批次",
            deletedAt: new Date().toISOString(),
            reason,
            by: "管理员",
          },
        ],
      };
    }
    return { ...s, batches, orders: nextOrders };
  };
  return (
    <>
      <Link className="back-link" to={`${ADMIN}/batches`}>
        <ArrowLeft size={16} />
        返回配送调度
      </Link>
      <PageHeading
        title={batch.name}
        description={`${batch.date} · ${batch.time} · 配送员 ${
          (batch as Record<string, any>).courierName ||
          data.staff.find((s) => s.id === batch.courierId)?.name ||
          "待指派"
        }`}
        action={
          <div className="button-row">
            <Button variant="secondary" onClick={() => setEdit(true)}>
              编辑批次 / 指派配送员
            </Button>
            {batchPrimaryAction(batch.status) && (
              <Button
                onClick={() => {
                  const action = batchPrimaryAction(batch.status);
                  if (action) begin(action);
                }}
              >
                <Send size={16} />
                {batchPrimaryAction(batch.status) === "PUBLISH"
                  ? "发布计划"
                  : "开始配送"}
              </Button>
            )}
            {batch.allowedActions?.includes("WITHDRAW_PUBLICATION") && (
              <Button
                variant="danger-outline"
                onClick={() => setWithdrawal(batch)}
              >
                撤回发布
              </Button>
            )}
          </div>
        }
      />
      <div className="batch-detail-summary">
        <Badge status={batch.status} />
        {batch.publishedAutomatically && (
          <span className="badge">自动发布</span>
        )}
        {(batch as Record<string, any>).isRegular && (
          <span className="badge">自动归集</span>
        )}
        {(batch as Record<string, any>).sealedAt && (
          <span className="badge">已封批</span>
        )}
        {batchCampusList.map((item) => (
          <CampusTag key={item.id} campus={item} />
        ))}
        {!batchCampusList.length && (
          <span className={batch.campusName ? "" : "muted"}>
            {batch.campusName || batch.campusId || "校区待定"}
          </span>
        )}
        <span>
          规划订单 <b>{orders.length}</b>
        </span>
        <span>
          可配送订单{" "}
          <b>
            {
              orders.filter(
                (o) => o.packingStatus === "PACKED" && !o.addressReview,
              ).length
            }
          </b>
        </span>
      </div>
      {batch.status === "PLANNED" && batch.publicationWithdrawnAt && (
        <Notice>本批次已撤回，恢复配送时请手动发布。</Notice>
      )}
      {batch.status === "PLANNED" && batch.autoPublishBlockedReason && (
        <Notice type="warning">
          自动发布未完成。{batch.autoPublishBlockedReason}
        </Notice>
      )}
      {(batch as Record<string, any>).isRegular &&
        batch.status === "PLANNED" &&
        !(batch as Record<string, any>).sealedAt && (
          <Notice>
            该批次由确认收款自动归集，接单截止前名单仍会更新；发布前需先结束接单并封批。
          </Notice>
        )}
      {batch.status === "PLANNED" &&
        !(batch as Record<string, any>).sealedAt &&
        !!(batch as Record<string, any>).slotId && (
          <Notice>
            接单截止或提前封批后才能发布批次；封批会冻结名单，不再自动加入新订单。
          </Notice>
        )}
      {mixedCampus && (
        <Notice type="error">
          批次包含多个校区的订单，跨校区无法出发。请先使用“拆分批次”按校区拆开，再安排配送。
        </Notice>
      )}
      {!canStart && !mixedCampus && (
        <Notice>
          批次允许提前规划，但有订单未装袋或地址待复核。开始配送会整批检查，不会静默出发一部分。
        </Notice>
      )}
      <Panel
        className="batch-orders"
        title="批次订单"
        action={
          <Button
            variant="secondary"
            disabled={
              ["DELIVERING", "COMPLETED", "CANCELLED"].includes(batch.status) ||
              !!(batch as Record<string, any>).sealedAt
            }
            onClick={() => begin("ADD")}
          >
            <Plus size={15} />
            添加订单
          </Button>
        }
      >
        {batchMembers.isError && (
          <Notice type="error">
            部分批次订单读取失败。
            <Button variant="text" onClick={() => void batchMembers.refetch()}>重试</Button>
          </Notice>
        )}
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th className="order-pickup-heading">提取码</th>
                <th>同学 / 电话</th>
                <th>目标楼栋</th>
                <th>申请 / 确认时段</th>
                <th>生产状态</th>
                <th>地址复核</th>
                <th>配送执行</th>
                <th>订单状态</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td>
                    <OrderPickupCode
                      pickup={adminPickupOf(o)}
                      href={`${ADMIN}/orders/${o.id}`}
                    />
                  </td>
                  <td>
                    <div className="batch-order-facts batch-order-contact">
                      <span>{o.nickname}</span>
                      <small>{o.phone}</small>
                    </div>
                  </td>
                  <td>
                    <div className="batch-order-facts">
                      <CampusTag
                        campus={campusOfOrder(data.campuses, data.buildings, o)}
                      />
                      <span>
                        {
                          data.buildings.find((b) => b.id === o.locationId)
                            ?.name
                        }
                      </span>
                    </div>
                  </td>
                  <td>
                    {(() => {
                      const requested =
                        (o as Record<string, any>).requestedSlotSnapshot ||
                        data.slots.find((slot) => slot.id === o.slotId);
                      const confirmed =
                        (o as Record<string, any>).confirmedSlotSnapshot ||
                        data.slots.find(
                          (slot) =>
                            slot.id ===
                            (o as Record<string, any>).confirmedSlotId,
                        );
                      return (
                        <div className="batch-order-facts">
                          <span>{requested?.name || "未记录申请"}</span>
                          <small>
                            {confirmed
                              ? `已确认：${confirmed.name}`
                              : "未确认名额"}
                          </small>
                        </div>
                      );
                    })()}
                  </td>
                  <td>
                    <Badge
                      status={
                        o.packingStatus === "PACKED" || o.packingStatus === "READY" ? o.packingStatus : "BLOCKED"
                      }
                    />
                  </td>
                  <td>
                    {o.addressReview ? (
                      <span className="red-text">待复核</span>
                    ) : (
                      "无需复核"
                    )}
                  </td>
                  <td>
                    {(batch as Record<string, any>).assignmentIds?.[
                      batch.orderIds.indexOf(o.id)
                    ] ? (
                      <span className="numeric" title="真实配送执行 ID">
                        {String(
                          (batch as Record<string, any>).assignmentIds[
                            batch.orderIds.indexOf(o.id)
                          ],
                        ).slice(0, 8)}
                      </span>
                    ) : (
                      "待分配"
                    )}
                  </td>
                  <td>
                    <Badge status={orderBadgeStatus(o)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!orders.length && (
          <Empty
            title="批次还没有订单"
            text="添加订单后，可以规划配送与检查生产进度。"
          />
        )}
      </Panel>
      <Panel title="批次操作">
        <div className="batch-actions">
          {[
            "REMOVE",
            "TRANSFER",
            "SPLIT",
            "MERGE",
            "RESCHEDULE",
            "CANCEL",
            "DELETE",
          ].map((m) => (
            <Button
              key={m}
              variant={m === "DELETE" ? "danger-outline" : "secondary"}
              disabled={
                m === "DELETE"
                  ? batch.status === "DELIVERING"
                  : ["DELIVERING", "COMPLETED"].includes(batch.status)
              }
              title={
                m === "DELETE" && batch.status === "DELIVERING"
                  ? "配送中批次不能删除，请先处理实际配送执行"
                  : undefined
              }
              onClick={() => begin(m)}
            >
              {labels[m]}
            </Button>
          ))}
        </div>
        <p className="form-hint">
          批量操作先预览影响，再确认执行。改期或取消会同步显示到用户订单中。
        </p>
      </Panel>
      {edit && <BatchForm batch={batch} onClose={() => setEdit(false)} />}{" "}
      {withdrawal && (
        <WithdrawPublication
          batch={withdrawal}
          onClose={() => setWithdrawal(null)}
        />
      )}
      {mode && (
        <Modal
          title={preview ? `确认影响 · ${labels[mode]}` : labels[mode]}
          onClose={() => {
            setMode("");
            setCommitBlockers([]);
          }}
          wide
        >
          {preview ? (
            <>
              <Notice>
                {labels[mode]}将影响 {selected.length || batch.orderIds.length}{" "}
                个订单。{reason && `原因：${reason}`}
              </Notice>
              {mode === "TRANSFER" && targetLabel && (
                <Notice>
                  转入 {targetLabel}
                  {newBatchNeeded && "。确认转移后，系统将自动生成批次。"}
                </Notice>
              )}
              {preview.blockers.length ? (
                <div className="blocker-list">
                  {preview.blockers.map((b) => (
                    <p key={b}>{b}</p>
                  ))}
                </div>
              ) : (
                <div className="impact-list">
                  {(selected.length ? selected : batch.orderIds).map((oid) => (
                    <span key={oid}>
                      {data.orders.find((o) => o.id === oid)?.pickupCode}
                    </span>
                  ))}
                  {mode === "RESCHEDULE" && (
                    <p>
                      新安排：{date} {time}
                    </p>
                  )}
                </div>
              )}
              {!!commitBlockers.length && (
                <Notice type="error">
                  <div>
                    操作被以下未结业务拦下：
                    {commitBlockers.map((blocker) => blocker.label).join("；")}
                  </div>
                  {hasWageBlocker(commitBlockers) && (
                    <div>
                      请先到{" "}
                      <Link className="text-link" to={`${ADMIN}/payroll`}>
                        工资结算
                      </Link>{" "}
                      为批次内的配送工资记录发放（若仍待配置，先补录策略），再回来删除。
                    </div>
                  )}
                </Notice>
              )}
              <div className="order-slot-change-actions">
                <Button variant="secondary" onClick={() => setPreview(null)}>
                  返回调整
                </Button>
                {!!preview.transferOrderIds?.length && (
                  <Button
                    onClick={() => begin("TRANSFER", preview.transferOrderIds)}
                  >
                    转移订单
                  </Button>
                )}
                <Button
                  busy={
                    pendingActions[
                      mode === "START"
                        ? `/admin/batches/${id}/start`
                        : mode === "PUBLISH"
                          ? `/admin/batches/${id}/publish`
                          : "/admin/batch-operations/commit"
                    ]
                  }
                  disabled={!!preview.blockers.length}
                  onClick={async () => {
                    const path =
                      mode === "START"
                        ? `/admin/batches/${id}/start`
                        : mode === "PUBLISH"
                          ? `/admin/batches/${id}/publish`
                          : "/admin/batch-operations/commit";
                    if (
                      await act(
                        path,
                        mode === "START" || mode === "PUBLISH"
                          ? { expectedVersion: batch.version }
                          : { planId: preview.id },
                        apply,
                        "POST",
                        undefined,
                        (e) => setCommitBlockers(trashBlockers(e)),
                      )
                    ) {
                      setMode("");
                      setCommitBlockers([]);
                      toast("批次操作已完成");
                    }
                  }}
                >
                  确认执行{labels[mode]}
                </Button>
              </div>
            </>
          ) : (
            <>
              {mode === "ADD" && !batchCampusId && (
                <Notice type="error">
                  该批次缺少明确校区，无法添加订单，请先核对旧数据。
                </Notice>
              )}
              {mode === "ADD" && batchCampusId && (
                <p className="form-hint">
                  本批次已锁定校区：
                  {batchCampusList.map((item) => item.name).join(" / ") ||
                    batch.campusName ||
                    batchCampusId}
                </p>
              )}
              {mode === "TRANSFER" && candidates.length > 1 && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setConfirmedTransferScope("");
                    setSelected(
                      selected.length === candidates.length
                        ? []
                        : candidates.map((order) => order.id),
                    );
                  }}
                >
                  {selected.length === candidates.length
                    ? "取消全选"
                    : "全选订单"}
                </Button>
              )}
              {["ADD", "REMOVE", "TRANSFER", "SPLIT"].includes(mode) && (
                <div className="select-orders">
                  {candidates.map((o) => (
                    <label className="checkbox-label" key={o.id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(o.id)}
                        onChange={(e) => {
                          setConfirmedTransferScope("");
                          setSelected((s) =>
                            e.target.checked
                              ? [...s, o.id]
                              : s.filter((x) => x !== o.id),
                          );
                        }}
                      />
                      <OrderPickupCode
                        pickup={adminPickupOf(o)}
                        href={`${ADMIN}/orders/${o.id}`}
                      />
                      <span>
                        {[
                          o.nickname,
                          data.buildings.find((b) => b.id === o.locationId)
                            ?.name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <Badge
                        status={
                          o.packingStatus === "PACKED" || o.packingStatus === "READY" ? o.packingStatus : "BLOCKED"
                        }
                      />
                    </label>
                  ))}
                  {!candidates.length && <Empty title="没有可选择的订单" />}
                </div>
              )}
              {["TRANSFER", "MERGE"].includes(mode) && hasTargets && (
                <Field
                  label={mode === "TRANSFER" ? "转移目标" : "目标批次"}
                  hint={
                    mode === "TRANSFER" && targetLabel
                      ? targetSlot
                        ? `${targetLabel}。${newBatchNeeded ? "确认转移后，系统将自动生成批次。" : "订单将加入该时段的批次。"}`
                        : `所选订单将按 ${targetBatch?.date} · ${targetBatch?.time} 配送。`
                      : undefined
                  }
                >
                  <select
                    value={targetSlot || targetBatch ? target : ""}
                    onChange={(event) => {
                      setTarget(event.target.value);
                      setConfirmedTransferScope("");
                    }}
                  >
                    <option value="">
                      {mode === "TRANSFER"
                        ? "请选择配送时段或批次"
                        : "请选择目标批次"}
                    </option>
                    {!!transferSlots.length && (
                      <optgroup label="配送时段">
                        {transferSlots.map((slot) => (
                          <option key={slot.id} value={`slot:${slot.id}`}>
                            {deliverySlotLabel(slot)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {!!existingTargets.length && (
                      <optgroup label="已有批次">
                        {existingTargets.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.date} · {item.time} · {item.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </Field>
              )}
              {mode === "TRANSFER" &&
                !hasTargets &&
                (slotsStatus?.loading ? (
                  <Notice>正在加载配送时段…</Notice>
                ) : slotsStatus?.error ? (
                  <>
                    <Notice type="error">
                      配送时段加载失败，请刷新后重试。
                    </Notice>
                    <Button variant="secondary" onClick={() => void refresh()}>
                      重新加载
                    </Button>
                  </>
                ) : (
                  <>
                    <Notice>当前校区暂无可接收订单的配送时段或批次。</Notice>
                    <Link className="btn secondary" to={`${ADMIN}/slots`}>
                      管理配送时段
                    </Link>
                  </>
                ))}
              {mode === "MERGE" && !hasTargets && (
                <Notice>
                  当前没有可用的同校区、同时段批次。跨时段调整可以直接转移订单。
                </Notice>
              )}
              {mode === "MERGE" && !hasTargets && !!orders.length && (
                <Button
                  variant="secondary"
                  onClick={() => begin("TRANSFER", batch.orderIds)}
                >
                  转移本批次订单
                </Button>
              )}
              {changesDeliveryDate && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={customerConfirmed}
                    onChange={(event) =>
                      setConfirmedTransferScope(
                        event.target.checked ? scopeSignature : "",
                      )
                    }
                  />
                  所选订单的客户均已同意新的配送日期
                </label>
              )}
              {mode === "RESCHEDULE" && (
                <>
                  <p className="form-hint delivery-form-intro">
                    配送日期 {date}。跨日调整可在「转移订单」中选择新时段。
                  </p>
                  {!!reschedulePresets.length && (
                    <Field label="填入已配置的时段">
                      <select
                        value={
                          reschedulePresets.find(
                            (slot) =>
                              slot.start === hours.start &&
                              slot.end === hours.end,
                          )?.id ?? ""
                        }
                        onChange={(event) => {
                          const slot = reschedulePresets.find(
                            (item) => item.id === event.target.value,
                          );
                          if (slot)
                            setHours({ start: slot.start, end: slot.end });
                          else setHours({ start: "", end: "" });
                          setTimeError("");
                        }}
                      >
                        <option value="">请选择时段或自行设置时间</option>
                        {reschedulePresets.map((slot) => (
                          <option key={slot.id} value={slot.id}>
                            {deliverySlotLabel(slot, false)}
                          </option>
                        ))}
                      </select>
                    </Field>
                  )}
                  <DeliveryTimeInputs
                    value={hours}
                    onChange={(value) => {
                      setHours(value);
                      setTimeError("");
                    }}
                    error={timeError}
                  />
                </>
              )}
              {canContinue && !["ADD", "PUBLISH", "START"].includes(mode) && (
                <Field label="操作原因（必填）">
                  <textarea
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="说明影响与原因，会保留操作记录"
                  />
                </Field>
              )}
              {mode === "START" && (
                <Notice>开始配送前会重新核对全部订单的装袋与地址状态。</Notice>
              )}
              {canContinue && (
                <Button
                  busy={previewing}
                  disabled={changesDeliveryDate && !customerConfirmed}
                  onClick={getPreview}
                >
                  预览操作影响
                  <ArrowRight size={16} />
                </Button>
              )}
            </>
          )}
        </Modal>
      )}
    </>
  );
}
const SLOT_STATUS_LABELS: Record<string, string> = {
  OPEN: "接单中",
  NOT_OPEN: "未到开放",
  CUTOFF: "已截单",
  SEALED: "提前封批",
  FULL: "已满",
  DISABLED: "人工停用",
  CONFIG_MISSING: "待补接单规则",
  ARCHIVED: "已归档",
  SERVICE_CLOSED: "服务暂停",
};

function toShanghaiInput(value?: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(" ", "T");
}

function localInputLabel(value?: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

const SLOT_TIME_LOCK_MESSAGES = {
  SEALED: "时段已封批，配送时间和接单窗口已锁定。",
  BATCH: "已生成配送批次，接单窗口已锁定。请到配送调度调整批次时间。",
  ORDER: "时段已有有效预约，配送时间和接单窗口已锁定。已有预约可通过订单改期。",
  OCCUPIED: "时段仍有预约占用，配送时间和接单窗口已锁定。",
};

function slotTimeLock(slot?: Slot) {
  if (slot?.editConstraints) return slot.editConstraints.timeLock;
  if (slot?.sealedAt) return "SEALED";
  if (slot?.batchCount) return "BATCH";
  if (slot?.pendingApplicationCount) return "ORDER";
  if (slot?.occupied) return "OCCUPIED";
  return null;
}

function slotEditorInstant(value?: string | null, saved?: string | null) {
  // Keep the original seconds and offset when the displayed minute is unchanged.
  return value && value === toShanghaiInput(saved)
    ? Date.parse(saved ?? "")
    : Date.parse(value ? `${value}+08:00` : "");
}

export function Slots() {
  const { data, act, toast, pendingActions } = useStore();
  const [editor, setEditor] = useState<
    { original?: Slot; changes: Partial<Slot> } | null
  >(null);
  const [slots, setSlots] = useState<Slot[]>(data.slots);
  const [slotError, setSlotError] = useState("");
  const [campuses, setCampuses] = useState<Campus[]>(data.campuses || []);
  const [campusFilter, setCampusFilter] = useState("");
  useEffect(() => {
    if (DEMO) {
      setCampuses(data.campuses || []);
      return;
    }
    let active = true;
    growthRequest<{ items: Campus[] }>("/admin/campuses")
      .then((result) => {
        if (active) setCampuses(result.items || []);
      })
      .catch(() => {
        if (active) setCampuses(data.campuses || []);
      });
    return () => {
      active = false;
    };
  }, [data.campuses]);
  const campusName = (slot: Slot) =>
    slot.campusName ||
    campuses.find((c) => c.id === slot.campusId)?.name ||
    "校区待定";
  const campusSlots = slots.filter(
    (slot) => !campusFilter || slot.campusId === campusFilter,
  );
  const dateFilter = useSlotDateFilter(
    campusSlots.map((slot) => (slot.batchWindow ?? slot).date),
  );
  const visibleSlots = campusSlots.filter((slot) => {
    const { date } = slot.batchWindow ?? slot;
    return (
      !dateFilter.error &&
      date >= dateFilter.range.start &&
      date <= dateFilter.range.end
    );
  });
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [removeSlot, setRemoveSlot] = useState<Slot | null>(null);
  const [removeReason, setRemoveReason] = useState("");
  const [removeError, setRemoveError] = useState("");
  const [sealSlot, setSealSlot] = useState<Slot | null>(null);
  const [sealPreview, setSealPreview] = useState<any>(null);
  const [sealReason, setSealReason] = useState("");
  const [sealBusy, setSealBusy] = useState(false);
  const [sealError, setSealError] = useState("");

  const reload = async () => {
    if (DEMO) return;
    const result = await growthRequest<{ items: Slot[] }>("/admin/slots");
    setSlots(result.items || []);
  };
  useEffect(() => setSlots(data.slots), [data.slots]);
  useEffect(() => {
    if (DEMO) return;
    let active = true;
    growthRequest<{ items: Slot[] }>("/admin/slots")
      .then((result) => {
        if (active) setSlots(result.items || []);
      })
      .catch((error) => {
        if (active) setSlotError((error as Error).message);
      });
    return () => {
      active = false;
    };
  }, []);

  const slotChanged = (message = "配送时段已更新") => {
    toast(message);
    void reload().catch((error) => setSlotError((error as Error).message));
  };
  const submitActions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (formErrors.submit)
      submitActions.current?.scrollIntoView({ block: "nearest" });
  }, [formErrors.submit]);

  const original = editor?.original;
  const current =
    original && (slots.find((slot) => slot.id === original.id) ?? original);
  const batchWindow = current?.batchWindow;
  const timeLock = slotTimeLock(current);
  const campusLocked = current?.editConstraints?.campusLocked ??
    !!(current?.batchCount || current?.pendingApplicationCount || current?.occupied);
  const fillingRules = !!(
    current && timeLock && timeLock !== "SEALED" &&
    (!current.openAt || !current.cutoffAt)
  );
  const openAtLocked = !!timeLock && (!fillingRules || !!current?.openAt);
  const cutoffAtLocked = !!timeLock && (!fillingRules || !!current?.cutoffAt);
  const openAt = toShanghaiInput(current?.openAt);
  const cutoffAt = toShanghaiInput(current?.cutoffAt);
  const edit = editor && {
    ...current,
    openAt,
    cutoffAt,
    ...editor.changes,
    ...(campusLocked && { campusId: current?.campusId }),
    ...(timeLock && { date: current?.date, start: current?.start, end: current?.end }),
    ...(openAtLocked && { openAt }),
    ...(cutoffAtLocked && { cutoffAt }),
  };
  const cutoffMs = slotEditorInstant(edit?.cutoffAt, current?.cutoffAt);
  const [, refreshCutoff] = useState(0);
  useEffect(() => {
    const delay = cutoffMs - Date.now();
    if (delay > 0 && delay <= 2_147_483_647) {
      const timer = window.setTimeout(
        () => refreshCutoff((value) => value + 1),
        delay,
      );
      return () => window.clearTimeout(timer);
    }
  }, [cutoffMs]);
  const canEnableAutoPublish = cutoffMs > Date.now();

  const changeDraft = (changes: Partial<Slot>) =>
    setEditor((previous) => previous && {
      ...previous, changes: { ...previous.changes, ...changes },
    });

  const openEditor = (slot?: Slot) => {
    setFormErrors({});
    setEditor({
      original: slot,
      changes: slot ? {} : {
        enabled: true,
        capacity: 30,
        campusId:
          campuses.filter((c) => c.selectionEnabled).length === 1
            ? campuses.find((c) => c.selectionEnabled)?.id
            : "",
      },
    });
  };

  const save = async () => {
    if (!edit) return;
    const errors: Record<string, string> = {};
    const windowChanged = !current || edit.date !== current.date ||
      edit.start !== current.start || edit.end !== current.end;
    const bookingChanged =
      !current || edit.openAt !== openAt || edit.cutoffAt !== cutoffAt;
    const campusChanged = !campusLocked && (!current || edit.campusId !== current.campusId);
    if (campusChanged && !edit.campusId)
      errors.campusId = "请选择配送校区";
    if (!edit.name?.trim()) errors.name = "请填写时段名称";
    if (windowChanged) {
      if (!edit.date) errors.date = "请选择配送日期";
      if (!edit.start) errors.start = "请选择预计配送开始时间";
      if (!edit.end) errors.end = "请选择预计配送结束时间";
      if (edit.start && edit.end && edit.start >= edit.end)
        errors.end = "预计配送结束时间必须晚于开始时间";
    }
    const savedOpenAt = current && edit.openAt === openAt ? current.openAt : edit.openAt;
    const savedCutoffAt = current && edit.cutoffAt === cutoffAt ? current.cutoffAt : edit.cutoffAt;
    if (windowChanged || bookingChanged) {
      if (!edit.openAt) errors.openAt = "请选择开放下单时间";
      if (!edit.cutoffAt) errors.cutoffAt = "请选择截单时间";
      const openMs = slotEditorInstant(edit.openAt, current?.openAt);
      const startMs = Date.parse(`${edit.date}T${edit.start}:00+08:00`);
      if (openMs >= startMs)
        errors.openAt = "开放下单时间必须早于预计配送开始时间";
      if (cutoffMs <= openMs)
        errors.cutoffAt = "截单时间必须晚于开放下单时间";
      if (cutoffMs >= startMs)
        errors.cutoffAt = "截单时间必须早于预计配送开始时间";
    }
    if (edit.autoPublish && (!current?.autoPublish || bookingChanged) && !(cutoffMs > Date.now()))
      errors.autoPublish = "自动发布需要未来的截单时间。";
    if (
      edit.capacity == null ||
      !Number.isSafeInteger(edit.capacity) ||
      edit.capacity < 1 ||
      edit.capacity > 100000
    )
      errors.capacity = "预约容量必须是 1 到 100000 之间的整数";
    else if (edit.capacity < (current?.occupied ?? 0))
      errors.capacity = "容量不能小于已占用数量";
    setFormErrors(errors);
    const first = Object.keys(errors)[0];
    if (first) {
      const target = document.querySelector(`[data-slot-field="${first}"]`);
      (target as HTMLElement | null)?.focus();
      return;
    }
    const enabled = edit.enabled ?? true;
    const autoPublish = edit.autoPublish ?? false;
    const changes: Partial<Slot> = {};
    if (campusChanged) changes.campusId = edit.campusId;
    if (windowChanged)
      Object.assign(changes, { date: edit.date, start: edit.start, end: edit.end });
    if (bookingChanged)
      Object.assign(changes, { openAt: savedOpenAt, cutoffAt: savedCutoffAt });
    if (!current || edit.name !== current.name) changes.name = edit.name;
    if (!current || edit.capacity !== current.capacity) changes.capacity = edit.capacity;
    if (!current || enabled !== current.enabled) changes.enabled = enabled;
    if (!current || autoPublish !== !!current.autoPublish) changes.autoPublish = autoPublish;
    const fields = Object.keys(changes) as (keyof Slot)[];
    // Background refresh can advance the version without touching the fields being saved.
    if (original && current && fields.some((field) => original[field] !== current[field])) {
      setFormErrors({
        submit: "其他操作已修改同一字段。请关闭后重新打开，核对最新值后再编辑。",
      });
      return;
    }
    if (current && fields.length === 0) {
      setEditor(null);
      return;
    }
    const id = edit.id || crypto.randomUUID();
    const slot = {
      ...edit,
      id,
      weekday: new Intl.DateTimeFormat("zh-CN", {
        weekday: "long",
        timeZone: "Asia/Shanghai",
      }).format(new Date(edit.date + "T12:00:00+08:00")),
      enabled,
      autoPublish,
      openAt: edit.openAt ? new Date(slotEditorInstant(edit.openAt, current?.openAt)).toISOString() : null,
      cutoffAt: edit.cutoffAt ? new Date(cutoffMs).toISOString() : null,
    } as Slot;
    let savedSlot = slot;
    if (
      await act(
        edit.id ? `/admin/slots/${id}` : "/admin/slots",
        { ...changes, expectedVersion: current?.version, reason: "" },
        (state) => ({
          ...state,
          slots: edit.id
            ? state.slots.map((x) => (x.id === id ? savedSlot : x))
            : [...state.slots, savedSlot],
        }),
        edit.id ? "PATCH" : "POST",
        (response) => {
          savedSlot = response as Slot;
        },
        (_error, message) => {
          setFormErrors((current) => ({ ...current, submit: message }));
          return true;
        },
      )
    ) {
      setEditor(null);
      toast("配送时段已保存");
      if (!DEMO) await reload().catch((error) => setSlotError((error as Error).message));
    }
  };

  const openSeal = async (slot: Slot) => {
    setSealSlot(slot);
    setSealPreview(null);
    setSealReason("");
    setSealError("");
    setSealBusy(true);
    try {
      const preview = await growthRequest(
        `/admin/slots/${slot.id}/seal/preview`,
        { method: "POST", body: { expectedVersion: (slot as any).version } },
      );
      setSealPreview(preview);
    } catch (error) {
      setSealError((error as Error).message);
    } finally {
      setSealBusy(false);
    }
  };

  const commitSeal = async () => {
    if (!sealSlot || !sealPreview) return;
    if (!sealReason.trim()) {
      setSealError("请填写封批原因");
      return;
    }
    setSealBusy(true);
    setSealError("");
    try {
      await growthRequest(`/admin/slots/${sealSlot.id}/seal`, {
        method: "POST",
        body: {
          expectedVersion:
            (sealPreview.slot as any)?.version ?? (sealSlot as any).version,
          planId: sealPreview.planId,
          reason: sealReason.trim(),
        },
      });
      toast("已结束接单并封批，名单已冻结");
      setSealSlot(null);
      await reload();
    } catch (error) {
      setSealError((error as Error).message);
    } finally {
      setSealBusy(false);
    }
  };

  return (
    <>
      <PageHeading
        title="配送时段"
        description="按具体日期开放预约；开放与截单时间决定申请资格，提前封批会冻结名单。"
        action={
          <div className="button-row slot-heading-actions">
            {!DEMO && (
              <SlotImportButton
                onImported={(count) => slotChanged(`已导入 ${count} 个配送时段`)}
              />
            )}
            <Button onClick={() => openEditor()}>
              <Plus size={17} />
              新建时段
            </Button>
          </div>
        }
      />
      <Notice>
        截单由服务器时间即时生效，不依赖定时任务；停止新预约不会取消已有配送。
      </Notice>
      {slotError && (
        <Notice type="error">
          <span role="alert">{slotError}</span>
        </Notice>
      )}
      <Panel>
        <div className="slot-filter-toolbar">
          {!!campuses.length && (
            <Field label="校区筛选">
              <CampusFilter
                campuses={campuses}
                value={campusFilter}
                onChange={setCampusFilter}
              />
            </Field>
          )}
          <SlotDateFilter filter={dateFilter} />
        </div>
        {!dateFilter.error && (
          <SlotDateSummary
            range={dateFilter.range}
            count={visibleSlots.length}
          />
        )}
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>校区</th>
                <th>日期 / 名称</th>
                <th>预计配送</th>
                <th>接单窗口</th>
                <th>容量 / 已占 / 剩余</th>
                <th>接单状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleSlots.map((s) => {
                const window = s.batchWindow ?? s;
                const state =
                  s.acceptanceStatus ||
                  (s.sealedAt ? "SEALED" : s.enabled ? "OPEN" : "DISABLED");
                return (
                  <tr key={s.id}>
                    <td>{campusName(s)}</td>
                    <td>
                      {window.date}
                      <small>
                        {window.weekday} · {s.name}
                      </small>
                    </td>
                    <td className="numeric">
                      {window.start} – {window.end}
                    </td>
                    <td className="numeric">
                      {localInputLabel(s.openAt)} 开放
                      <small>{localInputLabel(s.cutoffAt)} 截单</small>
                    </td>
                    <td>
                      {s.capacity} 单
                      <small>
                        已占 {s.occupied ?? 0} · 剩余{" "}
                        {s.remaining ?? s.capacity}
                      </small>
                    </td>
                    <td>
                      <span
                        className={`status ${state === "OPEN" ? "green" : ""}`}
                      >
                        {SLOT_STATUS_LABELS[state] || state}
                      </span>
                      <small>
                        {s.batchCount ?? 0} 个批次
                        {s.pendingApplicationCount
                          ? ` · ${s.pendingApplicationCount} 份待确认申请`
                          : ""}
                      </small>
                      {s.sealReason && <small>原因：{s.sealReason}</small>}
                      {s.autoPublish && <small>截单后自动发布</small>}
                    </td>
                    <td>
                      <div className="button-row slot-actions">
                        <button
                          className="text-button"
                          onClick={() => openEditor(s)}
                        >
                          编辑
                        </button>
                        {!s.sealedAt && (
                          <button
                            className="text-button"
                            onClick={() => void openSeal(s)}
                          >
                            提前封批
                          </button>
                        )}
                        <button
                          className="text-button"
                          onClick={() => {
                            setRemoveSlot(s);
                            setRemoveReason("");
                            setRemoveError("");
                          }}
                        >
                          移除
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!visibleSlots.length && (
          <Empty
            title={
              dateFilter.error
                ? "请调整日期范围"
                : !slots.length
                  ? "尚未配置配送时段"
                  : !campusSlots.length
                    ? "该校区暂无配送时段"
                    : "所选日期范围内暂无配送时段"
            }
            text={
              dateFilter.error
                ? "请检查上方开始日期和结束日期。"
                : slots.length && campusSlots.length
                  ? "可切换日期范围或选择“全部时段”查看。"
                  : "新建时段后会显示在这里。"
            }
          />
        )}
      </Panel>
      {!DEMO && (
        <SlotProposals
          slots={slots}
          buildings={data.buildings}
          onSaved={slotChanged}
        />
      )}
      {!DEMO && (
        <PaidArrangementProposals
          slots={slots}
          buildings={data.buildings}
          onSaved={slotChanged}
        />
      )}
      {!DEMO && <DeliveryRepairPanel />}
      {removeSlot && (
        <Modal title="移除配送时段" onClose={() => setRemoveSlot(null)}>
          <Notice>
            将归档「{campusName(removeSlot)} · {removeSlot.name}
            」，保留历史记录；有关联中的订单或批次时无法移除。
          </Notice>
          <Field label="移除原因（选填）">
            <input
              value={removeReason}
              onChange={(event) => setRemoveReason(event.target.value)}
            />
          </Field>
          {removeError && (
            <Notice type="error" reveal>
              <span role="alert">{removeError}</span>
            </Notice>
          )}
          <Button
            busy={pendingActions[`/admin/slots/${removeSlot.id}`]}
            onClick={async () => {
              const selected = removeSlot;
              setRemoveError("");
              const ok = await act(
                `/admin/slots/${selected.id}`,
                {
                  expectedVersion: (selected as Record<string, any>).version,
                  reason: removeReason,
                },
                (current) => ({
                  ...current,
                  slots: current.slots.filter(
                    (item) => item.id !== selected.id,
                  ),
                }),
                "DELETE",
                undefined,
                (_error, message) => {
                  setRemoveError(message);
                  return true;
                },
              );
              if (!ok) return;
              setSlots((current) =>
                current.filter((item) => item.id !== selected.id),
              );
              setRemoveSlot(null);
              toast("配送时段已移除，历史记录保留");
            }}
          >
            确认移除
          </Button>
        </Modal>
      )}
      {sealSlot && (
        <Modal title="提前封批" onClose={() => setSealSlot(null)}>
          <Notice>
            封批会立即结束「{campusName(sealSlot)} · {sealSlot.date} ·{" "}
            {sealSlot.name}
            」的新申请并冻结该时段名单； 不可撤销，需要继续接单请新建时段。
          </Notice>
          {!sealPreview && sealError && (
            <Notice type="error" reveal>
              <span role="alert">{sealError}</span>
            </Notice>
          )}
          {!sealPreview && sealBusy && <p>正在检查影响范围…</p>}
          {sealPreview && (
            <>
              {sealPreview.blockers?.length ? (
                <Notice type="error">
                  {sealPreview.blockers
                    .map((b: any) => b.message || b.code)
                    .join("；")}
                </Notice>
              ) : (
                <div className="form-hint">
                  将影响 {sealPreview.impact?.pendingApplications ?? 0}{" "}
                  份待确认申请， 涉及 {sealPreview.impact?.batchCount ?? 0}{" "}
                  个批次。
                  {sealPreview.impact?.campuses?.map((c: any) => (
                    <div key={c.campusId}>
                      {c.campusName}：{c.pendingApplications} 份待确认申请，
                      {c.batchCount} 个批次
                    </div>
                  ))}
                </div>
              )}
              <Field label="封批原因（必填）">
                <textarea
                  value={sealReason}
                  onChange={(event) => setSealReason(event.target.value)}
                  placeholder="例如：配送运力已满，提前结束接单"
                />
              </Field>
              {sealError && (
                <Notice type="error" reveal>
                  <span role="alert">{sealError}</span>
                </Notice>
              )}
              <Button
                busy={sealBusy}
                disabled={!!sealPreview.blockers?.length}
                onClick={commitSeal}
              >
                结束接单并封批
              </Button>
            </>
          )}
        </Modal>
      )}
      {edit && (
        <Modal
          title={edit.id ? "编辑配送时段" : "新建配送时段"}
          onClose={() => setEditor(null)}
        >
          <div className="slot-editor-form">
            {timeLock && (
              <div className="slot-editor-lock">
                <Notice>
                  <div role="status">
                    {batchWindow
                      ? fillingRules
                        ? "配送时间随批次同步，可补齐缺失的接单时间。"
                        : "配送时间随批次同步，接单窗口已锁定。"
                      : fillingRules
                        ? "原配送时间和已配置的接单时间已锁定，可补齐缺失的接单时间。"
                        : SLOT_TIME_LOCK_MESSAGES[timeLock]}
                  </div>
                  {current?.batchCount ? (
                    <Link
                      className="text-button"
                      to={
                        batchWindow
                          ? `${ADMIN}/batches/${encodeURIComponent(batchWindow.batchId)}`
                          : `${ADMIN}/batches`
                      }
                    >
                      前往配送调度 <ArrowRight size={16} aria-hidden="true" />
                    </Link>
                  ) : null}
                </Notice>
              </div>
            )}
            <Field
              label="配送校区"
              error={campusLocked ? undefined : formErrors.campusId}
              hint={
                campusLocked
                  ? "该时段已有业务记录，配送校区已锁定。"
                  : "每个时段只属于一个校区。"
              }
            >
              <select
                data-slot-field="campusId"
                value={edit.campusId || ""}
                disabled={campusLocked}
                onChange={(event) =>
                  changeDraft({ campusId: event.target.value })
                }
              >
                <option value="">请选择配送校区</option>
                {campuses
                  .filter((c) => c.selectionEnabled || c.id === edit.campusId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {!c.selectionEnabled ? "（已关闭）" : ""}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="配送日期" error={timeLock ? undefined : formErrors.date}>
              <input
                data-slot-field="date"
                type="date"
                value={batchWindow?.date ?? edit.date ?? ""}
                disabled={!!timeLock}
                onChange={(e) => changeDraft({ date: e.target.value })}
              />
            </Field>
            <Field label="时段名称" error={formErrors.name}>
              <input
                data-slot-field="name"
                value={edit.name || ""}
                onChange={(e) => changeDraft({ name: e.target.value })}
                placeholder="例如 晚间配送"
              />
            </Field>
            <div className="form-grid">
              <Field label="预计配送开始" error={timeLock ? undefined : formErrors.start}>
                <input
                  data-slot-field="start"
                  type="time"
                  value={batchWindow?.start ?? edit.start ?? ""}
                  disabled={!!timeLock}
                  onChange={(e) => changeDraft({ start: e.target.value })}
                />
              </Field>
              <Field label="预计配送结束" error={timeLock ? undefined : formErrors.end}>
                <input
                  data-slot-field="end"
                  type="time"
                  value={batchWindow?.end ?? edit.end ?? ""}
                  disabled={!!timeLock}
                  onChange={(e) => changeDraft({ end: e.target.value })}
                />
              </Field>
            </div>
            <div className="form-grid slot-booking-window">
              <Field
                label="开放下单时间"
                error={openAtLocked ? undefined : formErrors.openAt}
                hint={openAtLocked ? undefined : "按北京时间填写，可跨天"}
              >
                <input
                  data-slot-field="openAt"
                  type="datetime-local"
                  value={edit.openAt || ""}
                  disabled={openAtLocked}
                  onChange={(e) => changeDraft({ openAt: e.target.value })}
                />
              </Field>
              <Field
                label="截单时间"
                error={cutoffAtLocked ? undefined : formErrors.cutoffAt}
                hint={cutoffAtLocked ? undefined : "截单后立即停止新申请与自动归批"}
              >
                <input
                  data-slot-field="cutoffAt"
                  type="datetime-local"
                  value={edit.cutoffAt || ""}
                  disabled={cutoffAtLocked}
                  onChange={(e) => changeDraft({ cutoffAt: e.target.value })}
                />
              </Field>
            </div>
            <Field
              label="预约容量（单）"
              error={formErrors.capacity}
              hint={current?.occupied
                ? `已占用 ${current.occupied} 单，容量不得低于已占用数量。`
                : "容量仅适用于该校区时段。"}
            >
              <NumberInput
                data-slot-field="capacity"
                min={Math.max(1, current?.occupied ?? 0)}
                max={100000}
                value={edit.capacity}
                onValueChange={(capacity) =>
                  changeDraft({ capacity: capacity ?? undefined })
                }
              />
            </Field>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={edit.enabled ?? true}
                onChange={(e) => changeDraft({ enabled: e.target.checked })}
              />
              <span>
                人工开启接单
                <small>接单仍受时段开放、截单和封批规则约束。</small>
              </span>
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                data-slot-field="autoPublish"
                checked={edit.autoPublish ?? false}
                disabled={!edit.autoPublish && !canEnableAutoPublish}
                aria-describedby="slot-auto-publish-hint"
                aria-invalid={!!formErrors.autoPublish}
                onChange={(event) =>
                  changeDraft({ autoPublish: event.target.checked })
                }
              />
              截单后自动发布
            </label>
            <p className="form-hint" id="slot-auto-publish-hint">
              {formErrors.autoPublish ? (
                <span className="field-error" role="alert">{formErrors.autoPublish}</span>
              ) : canEnableAutoPublish
                ? "请在截单前开启并指派配送员。"
                : edit.cutoffAt
                  ? edit.autoPublish
                    ? "截单后可关闭自动发布，批次可在配送调度中手动发布。"
                    : "已截单，批次可在配送调度中手动发布。"
                  : "设置未来的截单时间后可开启自动发布。"}
            </p>
            <div ref={submitActions} className="slot-editor-actions">
              {formErrors.submit && (
                <Notice type="error" reveal>
                  <span role="alert">{formErrors.submit}</span>
                </Notice>
              )}
              <Button
                busy={
                  pendingActions[
                    edit?.id ? `/admin/slots/${edit.id}` : "/admin/slots"
                  ]
                }
                onClick={save}
              >
                保存时段
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

type SlotChangeListProps = {
  slots: Slot[];
  buildings?: DataState["buildings"];
  onSaved?: () => void;
};

export function PaidArrangementProposals(props: SlotChangeListProps) {
  return <SlotChangeList {...props} settled />;
}

export function SlotProposals(props: SlotChangeListProps) {
  return <SlotChangeList {...props} settled={false} />;
}

function SlotChangeList({
  slots,
  buildings = [],
  settled,
  onSaved,
}: SlotChangeListProps & {
  settled: boolean;
}) {
  const [orders, setOrders] = useState<AdminOrderView[]>([]);
  const [target, setTarget] = useState<AdminOrderView | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const result = await growthRequest<{ items: AdminOrderView[] }>(
        settled
          ? "/admin/orders?limit=100"
          : "/admin/orders?status=PENDING_CONFIRMATION&limit=100",
      );
      setOrders(
        (result.items || []).filter((order) =>
          settled
            ? !!order.confirmedSlotId &&
              ![
                "DELIVERING",
                "DELIVERY_EXCEPTION",
                "DELIVERED",
                "CANCELLED",
              ].includes(order.status)
            : order.status === "PENDING_CONFIRMATION",
        ),
      );
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [settled]);

  return (
    <Panel title={settled ? "已结算订单的配送时段" : "待结算订单的配送时段"}>
      {error && (
        <Notice type="error">
          <span role="alert">{error}</span>
        </Notice>
      )}
      <div className="button-row order-slot-refresh">
        <Button variant="secondary" busy={loading} onClick={() => void load()}>
          {settled ? "刷新已结算订单" : "刷新待结算订单"}
        </Button>
      </div>
      {!loading && !error && !orders.length ? (
        <Empty title={settled ? "暂无可调整的已结算订单" : "暂无待结算订单"} />
      ) : (
        !!orders.length && (
          <ul className="order-slot-list" role="list">
            {orders.map((order) => {
              const id =
                order.confirmedSlotId ||
                (order.slotProposal?.confirmed
                  ? order.slotProposal.slotId
                  : order.requestedSlotId || order.slotId);
              const slot = slots.find((item) => item.id === id);
              const parts = slotBlockParts(order.arrangement?.effective || slot);
              const legacy =
                order.slotProposal || order.arrangement?.pendingProposal;
              return (
                <li className="order-slot-row" key={order.id}>
                  <OrderPickupCode
                    pickup={adminPickupOf(order)}
                    href={`${ADMIN}/orders/${order.id}`}
                  />
                  <div className="order-slot-window">
                    {parts && (parts.name || parts.context || parts.time) ? (
                      <>
                        {parts.name && <strong>{parts.name}</strong>}
                        {(parts.context || parts.time) && (
                          <div className="order-slot-window-meta">
                            {parts.context && <span>{parts.context}</span>}
                            {parts.time && (
                              <span className="order-slot-time">{parts.time}</span>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <span>待安排</span>
                    )}
                    {legacy && <div className="muted">有旧改期建议</div>}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setTarget(order)}
                  >
                    调整配送时段
                  </Button>
                </li>
              );
            })}
          </ul>
        )
      )}
      {target && (
        <OrderSlotChangeDialog
          order={target}
          slots={slots}
          campusId={orderCampusId(buildings, target)}
          onClose={() => setTarget(null)}
          onSaved={(updated) => {
            setOrders((current) =>
              current.map((order) =>
                order.id === updated.id ? updated : order,
              ),
            );
            setTarget(null);
            onSaved?.();
          }}
        />
      )}
    </Panel>
  );
}

type DeliveryRepairRow = {
  slotId?: string | null;
  orderId?: string;
  pickupCode?: string;
  batchId?: string;
  batchIds?: string[];
  campusId?: string | null;
  campusIds?: string[];
  references?: {
    type: string;
    id: string;
    campusId?: string | null;
    deleted?: boolean;
  }[];
  name?: string;
  date?: string;
  status?: string;
  matchStatus?: string;
  candidateBatchIds?: string[];
  reasons?: string[];
  blockers?: string[];
  nextAction?: string;
};
type DeliveryRepairPreview = {
  readOnly: boolean;
  generatedAt: string;
  counts: Record<string, number>;
  campusScopeIssues?: DeliveryRepairRow[];
  unconfiguredSlots: DeliveryRepairRow[];
  paidUnassignedOrders: DeliveryRepairRow[];
  ambiguousGroups: DeliveryRepairRow[];
  detachedBatches: DeliveryRepairRow[];
  historicalCounts: Record<string, number>;
  nextSteps: string[];
};

export function DeliveryRepairPanel() {
  const [preview, setPreview] = useState<DeliveryRepairPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await growthRequest<DeliveryRepairPreview>(
        "/admin/delivery-repair/preview",
      );
      if (result.readOnly !== true)
        throw new Error("检查结果缺少只读标识，请联系管理员核对接口");
      setPreview(result);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const sections = [
    ["campusScopeIssues", "校区归属需核对的时段"],
    ["unconfiguredSlots", "待补接单规则的时段"],
    ["paidUnassignedOrders", "已结算但缺少有效分配的订单"],
    ["ambiguousGroups", "需核对的同范围旧批次"],
    ["detachedBatches", "关联信息需核对的批次"],
  ] as const;
  const historyLabels: Record<string, string> = {
    deliveredOrders: "已送达订单",
    cancelledOrders: "已取消订单",
    refundedOrders: "有退款订单",
    trashedOrders: "订单回收站",
    trashedBatches: "批次回收站",
    openAfterSaleOrders: "处理中售后订单",
  };
  return (
    <Panel title="旧数据履约检查">
      <p className="form-hint">
        按需读取旧时段、已结算订单和历史批次的关联情况。检查为只读，后续请使用时段配置与配送调度的明确操作。
      </p>
      <Button variant="secondary" busy={busy} onClick={() => void load()}>
        {preview ? "重新检查旧数据" : "查看旧数据检查"}
      </Button>
      {error && <Notice type="error">{error}</Notice>}
      {preview && (
        <>
          <p className="muted">
            检查时间 {formatDisplayTime(preview.generatedAt)} · 只读预览
          </p>
          {sections.map(([key, label]) => (
            <details key={key}>
              <summary>
                {label}：{preview.counts[key] ?? (preview[key] || []).length}
              </summary>
              {!(preview[key] || []).length ? (
                <p className="muted">未发现此类记录</p>
              ) : (
                <ul>
                  {(preview[key] || []).map((row, index) => (
                    <li
                      key={
                        row.orderId ||
                        row.batchId ||
                        `${row.slotId}-${row.campusId}-${index}`
                      }
                    >
                      <p>
                        {row.name ||
                          row.pickupCode ||
                          row.orderId ||
                          row.batchId ||
                          row.slotId}{" "}
                        {row.date || ""} {row.status || ""}
                      </p>
                      {row.orderId && (
                        <p className="form-hint">订单 ID：{row.orderId}</p>
                      )}
                      {row.batchId && (
                        <p className="form-hint">批次 ID：{row.batchId}</p>
                      )}
                      {row.slotId && (
                        <p className="form-hint">时段 ID：{row.slotId}</p>
                      )}
                      {row.campusId && (
                        <p className="form-hint">校区 ID：{row.campusId}</p>
                      )}
                      {!!row.campusIds?.length && (
                        <p className="form-hint">
                          涉及校区 ID：{row.campusIds.join("、")}
                        </p>
                      )}
                      {!!row.references?.length && (
                        <details>
                          <summary>关联记录：{row.references.length}</summary>
                          <ul>
                            {row.references.map((ref, refIndex) => (
                              <li key={`${ref.type}-${ref.id}-${refIndex}`}>
                                {ref.type} · {ref.id} · 校区{" "}
                                {ref.campusId || "待核对"}
                                {ref.deleted ? " · 已删除" : ""}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                      {!!row.batchIds?.length && (
                        <p className="form-hint">
                          批次：{row.batchIds.join("、")}
                        </p>
                      )}
                      {!!row.candidateBatchIds?.length && (
                        <p className="form-hint">
                          候选批次（需人工核对）：
                          {row.candidateBatchIds.join("、")}
                        </p>
                      )}
                      {!!row.reasons?.length && (
                        <p className="form-hint">
                          待核对原因：{row.reasons.join("、")}
                        </p>
                      )}
                      {!!row.blockers?.length && (
                        <p className="form-hint">
                          阻断项：{row.blockers.join("、")}
                        </p>
                      )}
                      {row.nextAction && <p>{row.nextAction}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </details>
          ))}
          <details>
            <summary>历史分类数量（保留原事实）</summary>
            <ul>
              {Object.entries(preview.historicalCounts).map(([key, count]) => (
                <li key={key}>
                  {historyLabels[key] || key}：{count}
                </li>
              ))}
            </ul>
          </details>
          <ul>
            {preview.nextSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}
