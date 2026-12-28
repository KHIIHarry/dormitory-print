import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Field, Notice, Panel } from "../components/ui";
import { useIdentity } from "../growth/identity";
import {
  ApiError,
  DEMO,
  isUncertainSubmission,
  mutation,
  request,
} from "../lib/api";
import type { Order, Position, Role } from "../lib/types";
import {
  DeviceTask,
  LOCATION_FAILURE_CODES,
  approvedLocationException,
  assignmentIdFor,
  batchOrderBlockers,
  batchProofPath,
  buildBatchProofPayload,
  canAdminDeliver,
  submissionErrorText,
  type CourierBatchView,
  type DeliveryOrderView,
  type LocationLimits,
} from "./task-state";
import { DeliveryPhotoPicker, useDeliveryPhotos } from "./delivery-photos";
import "./batch-proof.css";

type BatchDetail = { batch: CourierBatchView; orders: Order[] };

type BatchProofProps = {
  batchId: string;
  buildingId: string;
  buildingName: string;
  role: Role;
  limits: LocationLimits;
  onClose: () => void;
  onConfirmed: (delivered: Order[]) => void;
};

/**
 * Shared photos and one atomic batch request. The component never loops
 * single-order proof calls and never substitutes a batch id for an assignment.
 */
export function BatchProof({
  batchId,
  buildingId,
  buildingName,
  role,
  limits,
  onClose,
  onConfirmed,
}: BatchProofProps) {
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState<string[] | null>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState("");
  const [skipPhoto, setSkipPhoto] = useState(false);
  const [photoReason, setPhotoReason] = useState("");
  const [note, setNote] = useState("");
  const [adminCode, setAdminCode] = useState<string>(
    LOCATION_FAILURE_CODES[0][0],
  );
  const [adminReason, setAdminReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const { staff } = useIdentity();
  const adminCapable = canAdminDeliver(role, staff?.capabilities);
  const submitTask = useRef(new DeviceTask());

  const load = useCallback(async () => {
    const next = await request<BatchDetail>(`/courier/batches/${batchId}`);
    setDetail(next);
    return next;
  }, [batchId]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    load()
      .then(() => {
        if (alive) setLoadError("");
      })
      .catch((error: unknown) => {
        if (alive) setLoadError(submissionErrorText(error));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
      submitTask.current.cancel();
    };
  }, [load]);

  const orders = (detail?.orders || []).filter(
    (order) => order.locationId === buildingId && order.status !== "DELIVERED",
  );
  const blockersFor = (order: DeliveryOrderView) =>
    batchOrderBlockers(order, batchId, buildingId);
  const eligibleIds = orders
    .filter((order) => blockersFor(order).length === 0)
    .map((order) => order.id);
  const eligibleKey = eligibleIds.join("|");

  useEffect(() => {
    if (loading) return;
    setSelected((current) =>
      current === null
        ? eligibleIds
        : current.filter((id) => eligibleIds.includes(id)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eligibleKey, loading]);

  const chosen = selected ?? eligibleIds;
  const selectedOrders = orders.filter(
    (order) => chosen.includes(order.id) && !blockersFor(order).length,
  );
  // Photo ownership follows the same order ID even if the execution queue is reprioritized.
  const photoAnchor = selectedOrders.reduce<DeliveryOrderView | undefined>(
    (first, order) => !first || order.id < first.id ? order : first,
    undefined,
  );
  const anchorAssignment = photoAnchor ? assignmentIdFor(photoAnchor) : "";

  const identity = staff?.id || (DEMO ? "demo" : null);
  const photoDraft = useDeliveryPhotos(
    identity && detail
      ? JSON.stringify([identity, "batch", batchId, buildingId, detail.batch.publicationWithdrawnAt])
      : null,
    anchorAssignment === batchId ? "" : anchorAssignment,
    !loading && !skipPhoto && !loadError,
  );
  const approvedSelected = selectedOrders.filter(
    (order) => approvedLocationException(order) !== null,
  ).length;

  const toggle = (orderId: string, checked: boolean) =>
    setSelected((current) => {
      const base = current ?? eligibleIds;
      return checked
        ? Array.from(new Set([...base, orderId]))
        : base.filter((id) => id !== orderId);
    });

  const locate = () => {
    if (!navigator.geolocation) {
      setLocationError("当前设备不支持定位，无法提交批量送达");
      return;
    }
    setLocating(true);
    setLocationError("");
    navigator.geolocation.getCurrentPosition(
      (result) => {
        setPosition({
          latitude: result.coords.latitude,
          longitude: result.coords.longitude,
          accuracyMeters: result.coords.accuracy,
          capturedAt: new Date(result.timestamp).toISOString(),
          coordinateSystem: "WGS84",
        });
        setLocating(false);
      },
      (error) => {
        setLocating(false);
        setLocationError(
          error.code === 1
            ? "定位权限被拒绝，请在浏览器设置中允许定位"
            : "定位失败，请重试；如设备无法定位，可申请管理员定位例外",
        );
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    );
  };

  const submit = async () => {
    if (busy || photoDraft.pending) return;
    setErrors([]);
    setBusy(true);
    let fresh: BatchDetail;
    try {
      fresh = await load();
    } catch (error) {
      setBusy(false);
      setErrors([submissionErrorText(error)]);
      return;
    }
    if (
      (fresh.batch.publicationWithdrawnAt ?? null) !==
      (detail?.batch.publicationWithdrawnAt ?? null)
    ) {
      photoDraft.clear();
      setPosition(null);
      setNote("");
      setSkipPhoto(false);
      setPhotoReason("");
      setAdminReason("");
      setBusy(false);
      setErrors(["该批次已重新安排，请重新填写本次送达凭证"]);
      return;
    }
    // The write may already have committed (e.g. another tab or a lost
    // response). Match every selected assignment, never the order ID alone.
    const assignments = new Map(
      selectedOrders.map((row) => [row.id, assignmentIdFor(row)]),
    );
    const confirmedRows = (rows: Order[]) => {
      if (!assignments.size || assignments.size !== chosen.length) return null;
      const delivered = rows.filter(
        (row) =>
          row.status === "DELIVERED" &&
          row.batchId === batchId &&
          assignments.get(row.id) === assignmentIdFor(row),
      );
      return new Set(delivered.map((row) => row.id)).size === assignments.size
        ? delivered
        : null;
    };
    const completed = confirmedRows(fresh.orders);
    if (completed) {
      photoDraft.clear();
      setBusy(false);
      onConfirmed(completed);
      return;
    }
    const freshOrders = fresh.orders.filter(
      (order) =>
        order.locationId === buildingId &&
        assignments.get(order.id) === assignmentIdFor(order) &&
        batchOrderBlockers(order, batchId, buildingId).length === 0,
    );
    const { payload, errors: validation } = buildBatchProofPayload({
      batchId,
      buildingId,
      orders: freshOrders,
      selectedIds: chosen,
      photoAssetIds: photoDraft.ready.map(({ assetId }) => assetId),
      skipPhotoReason: skipPhoto ? photoReason : "",
      placementNote: note,
      position,
      maxAgeSeconds: limits.maxAgeSeconds,
      maxAccuracyMeters: limits.maxAccuracyMeters,
      adminSkip:
        adminCapable && role === "ADMIN" && !position
          ? { reason: adminReason, code: adminCode }
          : null,
      nowMs: Date.now(),
    });
    if (!payload) {
      setBusy(false);
      setErrors(validation);
      return;
    }
    const token = submitTask.current.start();
    if (token === undefined) {
      setBusy(false);
      return;
    }
    let delivered: Order[] | null = null;
    try {
      const result = await mutation<{ batchId: string; orders: Order[] }>(
        batchProofPath(batchId),
        payload,
      );
      if (result?.batchId === batchId && Array.isArray(result.orders))
        delivered = confirmedRows(result.orders);
      if (!delivered)
        throw new ApiError("INVALID_RESPONSE", "送达结果待核实", 200);
    } catch (error) {
      if (!submitTask.current.current(token)) return;
      const uncertain = isUncertainSubmission(error);
      let latest: BatchDetail | undefined;
      try {
        latest = await load();
        if (latest.batch.id === batchId)
          delivered = confirmedRows(latest.orders);
      } catch {
        // A failed read cannot establish whether the write was committed.
      }
      if (!delivered && submitTask.current.current(token)) {
        const issues = [submissionErrorText(error)];
        if (uncertain) issues.push("提交结果待核实，请刷新确认，避免重复提交");
        else if (
          latest &&
          payload.items.every((item) =>
            latest.orders.some(
              (row) =>
                row.id === item.orderId &&
                assignmentIdFor(row) === item.deliveryAssignmentId &&
                row.version === item.expectedVersion &&
                row.status === "DELIVERING",
            ),
          )
        )
          issues.push("本次批量提交未生效，所有订单保持原状态");
        else
          issues.push(
            latest ? "订单状态已变化，请重新核对" : "请刷新核对订单状态",
          );
        setErrors(issues);
      }
    } finally {
      if (submitTask.current.finish(token)) {
        setBusy(false);
        if (delivered) {
          photoDraft.clear();
          onConfirmed(delivered);
        }
      }
    }
  };

  return (
    <Panel className="batch-proof" title={`${buildingName} · 批量送达`}>
      <p className="batch-proof-hint">
        勾选同一批次、同一楼栋的订单，现场拍摄 1–5
        张共享交付照片。所有订单核对通过后一起确认送达。
      </p>
      {loading ? (
        <p className="batch-proof-muted">正在获取最新订单状态…</p>
      ) : null}
      {loadError ? (
        <Notice>
          <p>{loadError}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setLoading(true);
              load()
                .then(() => setLoadError(""))
                .catch((error: unknown) =>
                  setLoadError(submissionErrorText(error)),
                )
                .finally(() => setLoading(false));
            }}
          >
            重新加载
          </Button>
        </Notice>
      ) : null}
      {!loading && !loadError && !orders.length ? (
        <p className="batch-proof-muted">本楼栋暂无可交付订单。</p>
      ) : null}
      {!orders.length && errors.length > 0 && (
        <Notice type="warning" reveal>
          {errors.join("。")}
        </Notice>
      )}
      {orders.length ? (
        <>
          <ul className="batch-proof-orders">
            {orders.map((order) => {
              const blockers = blockersFor(order);
              const checked = chosen.includes(order.id);
              const approval = approvedLocationException(order);
              return (
                <li key={order.id} className="batch-proof-order">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!!blockers.length}
                      onChange={(event) =>
                        toggle(order.id, event.target.checked)
                      }
                    />
                    <span>
                      <strong>{order.pickupCode || order.id}</strong>
                      <small>
                        {order.nickname || "未命名"} · 执行{" "}
                        {assignmentIdFor(order) || "缺失"} · 订单 v
                        {order.version} · 执行 v
                        {order.assignment?.version ?? "?"}
                      </small>
                    </span>
                  </label>
                  {blockers.length ? (
                    <ul className="batch-proof-blockers">
                      {blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  ) : null}
                  {role === "COURIER" && approval ? (
                    <p className="batch-proof-approved">
                      服务端已批准定位例外 #{approval.id}
                      {approval.reason ? `：${approval.reason}` : ""}
                      {approval.failureCode
                        ? `（${approval.failureCode}）`
                        : ""}
                      。仅对当前配送执行与版本有效。
                    </p>
                  ) : checked && !blockers.length && role === "COURIER" ? (
                    <LocationExceptionRequest
                      orderId={order.id}
                      expectedVersion={order.version}
                      onRequested={() => void load().catch(() => undefined)}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>

          <section className="batch-proof-section">
            <h3>共享交付照片</h3>
            <DeliveryPhotoPicker draft={photoDraft} batch disabled={busy} skip={skipPhoto} />
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={skipPhoto}
                onChange={(event) => {
                  setSkipPhoto(event.target.checked);
                  if (event.target.checked) photoDraft.clear();
                }}
              />
              <span>本次无法拍照，填写免拍照原因</span>
            </label>
            {skipPhoto ? (
              <Field label="免拍照原因（必填，客户可见）">
                <textarea
                  value={photoReason}
                  maxLength={1000}
                  onChange={(event) => setPhotoReason(event.target.value)}
                  placeholder="例如：客户要求放置在门口并已电话确认，无需拍照"
                />
              </Field>
            ) : null}
          </section>

          <section className="batch-proof-section">
            <h3>定位（逐单校验）</h3>
            <Button
              variant="secondary"
              busy={locating}
              busyLabel="正在定位…"
              onClick={locate}
            >
              获取当前位置
            </Button>
            {position ? (
              <div className="location-result">
                <strong>
                  {position.latitude.toFixed(5)},{" "}
                  {position.longitude.toFixed(5)}
                </strong>
                <p>
                  WGS84 · ±{Math.round(position.accuracyMeters)} m ·{" "}
                  {new Date(position.capturedAt).toLocaleTimeString("zh-CN", {
                    hour12: false,
                  })}
                </p>
              </div>
            ) : null}
            {selectedOrders.length ? (
              <p className="batch-proof-muted">
                已选 {selectedOrders.length} 单；服务端已批准定位例外{" "}
                {approvedSelected} 单。
                {position
                  ? " 本次批量提交将统一使用最新一次真实定位。"
                  : approvedSelected === selectedOrders.length
                    ? " 本次全部订单按各自当前配送执行的服务端批准提交。"
                    : " 未获批准且没有定位的订单会阻止整批提交。"}
              </p>
            ) : null}
            {locationError ? (
              <Notice type="error" reveal>{locationError}</Notice>
            ) : null}
            {role === "ADMIN" && !adminCapable && !position ? (
              <p className="field-error">
                当前管理员账号没有 delivery.manage 权限，不能跳过定位。
              </p>
            ) : null}
            {role === "ADMIN" && adminCapable && !position ? (
              <div className="batch-proof-admin-skip">
                <p className="batch-proof-muted">
                  管理员跳过定位时必须填写原因并选择失败代码。
                </p>
                <Field label="定位失败代码">
                  <select
                    value={adminCode}
                    onChange={(event) => setAdminCode(event.target.value)}
                  >
                    {LOCATION_FAILURE_CODES.map(([code, label]) => (
                      <option key={code} value={code}>
                        {label}（{code}）
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="跳过定位原因">
                  <textarea
                    value={adminReason}
                    maxLength={1000}
                    onChange={(event) => setAdminReason(event.target.value)}
                  />
                </Field>
              </div>
            ) : null}
          </section>

          <Field label="摆放说明（选填，全部订单共用；客户凭证可见）">
            <textarea
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              placeholder="例如：已放入 1 栋一楼取件架第二层"
            />
          </Field>

          {errors.length ? (
            <Notice>
              <ul>
                {errors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            </Notice>
          ) : null}
          <div className="button-row batch-proof-actions">
            <Button
              onClick={() => void submit()}
              busy={busy}
              busyLabel="正在提交…"
              disabled={!selectedOrders.length || photoDraft.pending}
            >
              确认批量送达（{selectedOrders.length} 单）
            </Button>
            <Button variant="text" onClick={onClose} disabled={busy}>
              取消
            </Button>
          </div>
        </>
      ) : null}
    </Panel>
  );
}

/** Explicit, per-assignment request; approval remains an admin/server decision. */
export function LocationExceptionRequest({
  orderId,
  expectedVersion,
  onRequested,
}: {
  orderId: string;
  expectedVersion: number;
  onRequested?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState<string>(LOCATION_FAILURE_CODES[0][0]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const send = async () => {
    if (busy) return;
    if (!reason.trim()) {
      setError("请填写定位失败的具体原因");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await mutation(`/courier/orders/${orderId}/location-exception`, {
        expectedVersion,
        code,
        reason: reason.trim(),
      });
      setMessage("已提交，等待管理员审批；批准前不能跳过定位。");
      setReason("");
      onRequested?.();
    } catch (failure) {
      setError(submissionErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="batch-proof-exception">
      <Button
        variant="text"
        type="button"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "收起定位例外申请" : "申请定位例外（需管理员审批）"}
      </Button>
      {open ? (
        <div className="batch-proof-exception-form">
          <Field label="定位失败代码">
            <select
              value={code}
              onChange={(event) => setCode(event.target.value)}
            >
              {LOCATION_FAILURE_CODES.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}（{value}）
                </option>
              ))}
            </select>
          </Field>
          <Field label="原因">
            <textarea
              value={reason}
              maxLength={1000}
              onChange={(event) => setReason(event.target.value)}
              placeholder="说明为什么无法在该配送执行中获取真实定位"
            />
          </Field>
          <Button
            variant="secondary"
            type="button"
            busy={busy}
            busyLabel="正在提交…"
            onClick={() => void send()}
          >
            提交定位例外申请
          </Button>
          {message ? <p className="batch-proof-muted">{message}</p> : null}
          {error ? <Notice type="error" reveal>{error}</Notice> : null}
        </div>
      ) : null}
    </div>
  );
}
