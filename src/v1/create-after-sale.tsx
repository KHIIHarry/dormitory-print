import { useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, FileText, Search } from "lucide-react";
import { useSubmit } from "../admin/growth/common";
import { useSearchTerm } from "../components/search-suggestions";
import { Badge, Button, Field, Modal, Notice } from "../components/ui";
import { growthRequest, useGrowthResource } from "../growth/client";
import { ADMIN, money } from "../lib/api";
import type { components } from "../lib/api-schema";
import { formatDisplayTime } from "../lib/display-format";
import "./create-after-sale.css";

type Options = components["schemas"]["SaleOrderOptions"];
type Line = components["schemas"]["RefundLine"];
type Plan = "full" | "partial" | "reprint";

function amount(line: Line, quantity: number) {
  return line.unitCents * quantity + Math.min(quantity, line.extraCentUnits);
}

// The API labels each quote line "1. 服务 · 文件名". Group only by the
// original file key, never by filename (two uploads can share a name).
function refundGroups(lines: Line[]) {
  const groups: {
    fileId: string;
    name: string;
    items: { row: Line; service: string }[];
  }[] = [];
  for (const row of lines) {
    const split = row.label.indexOf(" · ");
    const suffix = row.lineKey.lastIndexOf(":");
    const fileId = suffix > 0 ? row.lineKey.slice(0, suffix) : "";
    const name = split >= 0 ? row.label.slice(split + 3) : "";
    const service = split >= 0 ? row.label.slice(0, split) : row.label;
    const last = groups.at(-1);
    if (
      last &&
      fileId &&
      last.fileId === fileId &&
      name &&
      last.name === name
    ) {
      last.items.push({ row, service });
    } else {
      groups.push({ fileId, name, items: [{ row, service }] });
    }
  }
  return groups;
}

function OrderSearch({
  initial,
  select,
}: {
  initial: string;
  select: (id: string, query: string) => void;
}) {
  const [query, setQuery] = useState(initial);
  const [offset, setOffset] = useState(0);
  const term = useSearchTerm(query, 1);
  const search = useGrowthResource<components["schemas"]["SaleOrderMatches"]>(
    term
      ? `/admin/after-sale-orders?q=${encodeURIComponent(term)}&offset=${offset}`
      : null,
  );
  return (
    <div className="case-search">
      <div className="case-input">
        <Search aria-hidden size={18} />
        <Field label="查找订单">
          <input
            type="search"
            value={query}
            autoComplete="off"
            maxLength={100}
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="search"
            placeholder="输入提取码或订单号"
            onChange={(e) => {
              setQuery(e.target.value);
              setOffset(0);
            }}
          />
        </Field>
      </div>
      {search.error ? (
        <Notice type="error">
          {search.error}{" "}
          <button type="button" onClick={search.reload}>
            重试
          </button>
        </Notice>
      ) : search.loading ? (
        <p role="status">正在查找订单…</p>
      ) : search.data?.items.length === 0 ? (
        <p role="status">未找到订单，请检查提取码或订单号</p>
      ) : (
        search.data?.items.map((row) => (
          <button
            type="button"
            key={row.id}
            className="case-result"
            onClick={() => select(row.id, term)}
          >
            <span>
              <span className="case-code">
                <strong>{row.pickupCode}</strong>
                <Badge status={row.status} />
              </span>
              <span className="case-meta">
                {row.nickname} ·{" "}
                <time>{formatDisplayTime(row.createdAt).slice(0, 16)}</time>
              </span>
            </span>
            <b>{money(row.totalCents)}</b>
            <ChevronRight size={17} aria-hidden />
          </button>
        ))
      )}
      {(offset > 0 || search.data?.hasMore) && (
        <div className="case-pages">
          <Button
            variant="secondary"
            disabled={!offset || search.loading}
            onClick={() => setOffset(offset - 10)}
          >
            上一页
          </Button>
          <Button
            variant="secondary"
            disabled={!search.data?.hasMore || search.loading}
            onClick={() => setOffset(offset + 10)}
          >
            下一页
          </Button>
        </div>
      )}
    </div>
  );
}

export function CreateAfterSale({
  onClose,
  onCreated,
  initialQuery,
}: {
  onClose: () => void;
  onCreated: (id: string) => void;
  initialQuery: string;
}) {
  const submit = useSubmit();
  const [query, setQuery] = useState(initialQuery);
  const [id, setId] = useState("");
  const resource = useGrowthResource<Options>(
    id ? `/admin/orders/${encodeURIComponent(id)}/after-sale-options` : null,
  );
  const order = resource.data;
  function reset() {
    submit.setError("");
    setId("");
  }
  return (
    <Modal
      title="管理员代建售后"
      className="case-modal"
      onClose={() => !submit.pending && onClose()}
    >
      {!id ? (
        <OrderSearch
          initial={query}
          select={(id, term) => {
            setQuery(term);
            setId(id);
          }}
        />
      ) : !order ? (
        <div className="case-search">
          {resource.error ? (
            <Notice type="error">
              {resource.error} <button onClick={resource.reload}>重试</button>
            </Notice>
          ) : (
            <p role="status">正在读取订单…</p>
          )}
          <Button variant="secondary" onClick={reset}>
            返回搜索
          </Button>
        </div>
      ) : (
        <CaseForm
          order={order}
          submit={submit}
          reset={reset}
          onCreated={onCreated}
          refresh={resource.reload}
          refreshing={resource.refreshing}
          loadError={resource.error}
        />
      )}
    </Modal>
  );
}

function CaseForm({
  order,
  submit,
  reset,
  onCreated,
  refresh,
  refreshing,
  loadError,
}: {
  order: Options;
  submit: ReturnType<typeof useSubmit>;
  reset: () => void;
  onCreated: (id: string) => void;
  refresh: () => void;
  refreshing: boolean;
  loadError: string;
}) {
  const [reason, setReason] = useState("");
  const [customer, setCustomer] = useState(false);
  const [plan, setPlan] = useState<Plan>("full");
  const [selected, setSelected] = useState<Record<string, string>>({});
  const partial = plan === "partial";
  const reprint = plan === "reprint";
  const blocked = !order.settled || order.fullyRefunded || !!order.openCaseId;
  const lines = order.lines.filter((line) => line.remainingQuantity > 0);
  const affected = partial
    ? lines.filter((row) => Object.hasOwn(selected, row.lineKey))
    : [];
  const invalid = (row: Line) => {
    const value = Number(selected[row.lineKey]);
    return (
      !Number.isInteger(value) || value < 1 || value > row.remainingQuantity
    );
  };
  const valid =
    !partial ||
    (affected.length > 0 && affected.length <= 200 && !affected.some(invalid));
  const total = reprint
    ? 0
    : partial
      ? Math.min(
          order.remainingCashCents,
          affected.reduce(
            (sum, row) => sum + amount(row, Number(selected[row.lineKey])),
            0,
          ),
        )
      : order.remainingCashCents;
  const disabled =
    blocked ||
    !!loadError ||
    refreshing ||
    !submit.online ||
    !reason.trim() ||
    !valid ||
    (customer && order.started) ||
    (partial && total === 0);
  async function create() {
    if (disabled) return;
    const body: components["schemas"]["AdminCaseInput"] = {
      expectedVersion: order.version,
      responsibility: customer ? "CUSTOMER" : "MERCHANT",
      solution: reprint ? "REPRINT" : "REFUND",
      reason: reason.trim(),
      affectedItems: affected.map((row) => ({
        lineKey: row.lineKey,
        quantity: Number(selected[row.lineKey]),
      })),
    };
    const result = await submit.run(
      () =>
        growthRequest<{ id: string }>(
          `/admin/orders/${encodeURIComponent(order.id)}/after-sales`,
          { method: "POST", body },
        ),
      "售后单已创建",
    );
    if (result.ok) onCreated(result.data.id);
    else refresh();
  }
  return (
    <form
      className="case-draft"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <div className="case-body">
        <fieldset disabled={submit.pending} className="case-fields">
          <div className="case-summary">
            <div className="case-code">
              <strong>{order.pickupCode}</strong>
              <Badge status={order.status} />
              <button type="button" onClick={reset}>
                换单
              </button>
            </div>
            <span className="case-meta">
              {order.nickname} ·{" "}
              <time>{formatDisplayTime(order.createdAt).slice(0, 16)}</time>
            </span>
            {order.settled && (
              <div className="case-cash">
                <span>
                  实收 <b>{money(order.cashReceivedCents)}</b>
                </span>
                <span>
                  已退 <b>{money(order.refundedCents)}</b>
                </span>
                <span>
                  可退 <b>{money(order.remainingCashCents)}</b>
                </span>
              </div>
            )}
          </div>
          {order.openCaseId ? (
            <Link
              className="case-existing"
              to={`${ADMIN}/after-sales/${order.openCaseId}`}
            >
              查看进行中的售后单 <ChevronRight size={17} />
            </Link>
          ) : !order.settled ? (
            <p role="status">订单尚未结算，暂不能建单。</p>
          ) : order.fullyRefunded ? (
            <p role="status">
              {order.cashReceivedCents ? "订单已全额退款" : "零元结算已取消"}
            </p>
          ) : (
            <>
              <div role="group" aria-label="责任归属" className="case-choice">
                <span>责任归属</span>
                <button
                  type="button"
                  aria-pressed={!customer}
                  onClick={() => setCustomer(false)}
                >
                  商家责任
                </button>
                <button
                  type="button"
                  aria-pressed={customer}
                  disabled={order.started}
                  onClick={() => {
                    setCustomer(true);
                    setPlan("full");
                  }}
                >
                  客户原因
                </button>
                {order.started && <small>已开印，仅支持商家责任售后</small>}
              </div>
              <div role="group" aria-label="客户选择" className="case-choice">
                <span>客户选择</span>
                <button
                  type="button"
                  aria-pressed={plan === "full"}
                  onClick={() => setPlan("full")}
                >
                  {order.cashReceivedCents ? "整单退款" : "取消订单"}
                </button>
                {order.cashReceivedCents > 0 && (
                  <button
                    type="button"
                    aria-pressed={partial}
                    disabled={customer || !lines.length}
                    onClick={() => setPlan("partial")}
                  >
                    部分退款
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={reprint}
                  disabled={customer}
                  onClick={() => setPlan("reprint")}
                >
                  免费重做
                </button>
              </div>
              {partial && (
                <div className="case-lines">
                  <span>
                    受影响项目{order.deliveryFeeCents > 0 && "（不含配送费）"}
                  </span>
                  {refundGroups(lines).map(({ name, items }) => (
                    <div
                      className="case-file"
                      key={items[0].row.lineKey}
                      role="group"
                      aria-label={name || undefined}
                    >
                      {name && (
                        <div className="case-filename">
                          <FileText size={16} aria-hidden />
                          <span>{name}</span>
                        </div>
                      )}
                      {items.map(({ row, service }) => {
                        const key = row.lineKey;
                        const checked = Object.hasOwn(selected, key);
                        return (
                          <div className="case-line" key={key}>
                            <label className="case-check">
                              <input
                                type="checkbox"
                                aria-label={row.label}
                                checked={checked}
                                onChange={(e) => {
                                  const next = { ...selected };
                                  if (e.target.checked) next[key] = "1";
                                  else delete next[key];
                                  setSelected(next);
                                }}
                              />
                              <span className="case-service">
                                <span>{service}</span>
                                <small>
                                  可退 {row.remainingQuantity} {row.unit}
                                </small>
                              </span>
                              <span className="case-price">
                                {checked
                                  ? invalid(row)
                                    ? "—"
                                    : `退 ${money(amount(row, Number(selected[key])))}`
                                  : money(amount(row, row.remainingQuantity))}
                              </span>
                            </label>
                            {checked && (
                              <Field
                                label={`退款数量（${row.unit}）`}
                                error={
                                  invalid(row)
                                    ? `填 1–${row.remainingQuantity} 的整数`
                                    : undefined
                                }
                              >
                                <input
                                  type="number"
                                  inputMode="numeric"
                                  min={1}
                                  max={row.remainingQuantity}
                                  step={1}
                                  aria-label={`${row.label} 数量`}
                                  value={selected[key]}
                                  onChange={(e) =>
                                    setSelected({
                                      ...selected,
                                      [key]: e.target.value,
                                    })
                                  }
                                />
                              </Field>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                  {affected.length > 200 && (
                    <small role="alert">一次最多选择 200 项</small>
                  )}
                  {valid && total === 0 && (
                    <small role="alert">所选项目折后为零，无现金可退</small>
                  )}
                </div>
              )}
              <Field label="售后原因">
                <textarea
                  rows={2}
                  value={reason}
                  maxLength={2000}
                  required
                  placeholder="描述问题和客户诉求"
                  onChange={(e) => setReason(e.target.value)}
                />
              </Field>
              {(!submit.online || loadError || submit.error) && (
                <Notice type="error" reveal>
                  <span role="alert">
                    {!submit.online
                      ? "当前离线，请联网后提交"
                      : loadError || submit.error}
                  </span>
                  {loadError && (
                    <button type="button" onClick={refresh}>
                      重试
                    </button>
                  )}
                </Notice>
              )}
            </>
          )}
        </fieldset>
      </div>
      {!blocked && (
        <div className="case-actions">
          <div className="case-total" aria-live="polite">
            <span>{reprint ? "重做费用" : "建议退款"}</span>
            <strong>{valid ? money(total) : "—"}</strong>
          </div>
          <Button type="submit" busy={submit.pending} disabled={disabled}>
            提交售后
          </Button>
        </div>
      )}
    </form>
  );
}
