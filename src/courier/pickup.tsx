import { useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Clock, MapPin, Package, PackageCheck } from "lucide-react";
import { RefreshStatus, ResourceSkeleton } from "../components/feedback";
import {
  Badge,
  Button,
  Empty,
  ErrorState,
  Field,
  Modal,
  Notice,
  Panel,
} from "../components/ui";
import { growthRequest, useGrowthResource } from "../growth/client";
import { useIdentity } from "../growth/identity";
import { DEMO } from "../lib/api";
import { formatDisplayTime } from "../lib/display-format";
import { useStore } from "../lib/store";
import type { PickupLocation } from "../lib/types";
import "./pickup.css";

type PickupStatus = "READY_FOR_PICKUP" | "PICKED_UP";
type PickupOrder = {
  id: string;
  pickupCode: string;
  status: PickupStatus;
  createdAt: string;
  pickedUpAt?: string | null;
  version: number;
  pickupSnapshot: PickupLocation;
  fileCount: number;
};
type PickupPage = {
  items: PickupOrder[];
  nextCursor?: string | null;
  counts?: { ready: number; pickedUp: number };
};

function PickupTaskCard({
  order,
  onConfirm,
}: {
  order: PickupOrder;
  onConfirm: () => void;
}) {
  return (
    <Panel className="courier-batch courier-pickup-task">
      <div className="courier-batch-heading">
        <Badge status={order.status} />
        <span className="courier-pickup-task-code">
          提取码 <strong>{order.pickupCode}</strong>
        </span>
      </div>
      <p>
        <MapPin size={16} aria-hidden="true" />{" "}
        <span>{order.pickupSnapshot.address}</span>
      </p>
      {order.pickupSnapshot.hours && (
        <p>
          <Clock size={16} aria-hidden="true" />{" "}
          <span>{order.pickupSnapshot.hours}</span>
        </p>
      )}
      <div className="courier-batch-footer">
        <span>
          <PackageCheck size={17} aria-hidden="true" />
          {order.fileCount} 个文件
        </span>
        {order.status === "READY_FOR_PICKUP" ? (
          <Button
            onClick={onConfirm}
            aria-label={`登记已领取 ${order.pickupCode}`}
          >
            登记已领取
          </Button>
        ) : (
          <span>
            {order.pickedUpAt ? "登记时间" : "下单时间"}{" "}
            {formatDisplayTime(order.pickedUpAt ?? order.createdAt)}
          </span>
        )}
      </div>
    </Panel>
  );
}

export function CourierPickup() {
  const { generation } = useIdentity();
  const [params, setParams] = useSearchParams();
  const search = params.get("q") ?? "";
  const status: PickupStatus =
    params.get("status") === "PICKED_UP" ? "PICKED_UP" : "READY_FOR_PICKUP";
  const changeFilter = (key: string, value: string) => {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  };
  const query = new URLSearchParams({ status });
  if (search.trim()) query.set("q", search.trim());
  return (
    <div className="courier-pickup-page">
      <div className="courier-greeting courier-pickup-greeting">
        <div>
          <h1>自取订单</h1>
          <p>确认资料已被取走后，登记领取完成。</p>
        </div>
        <span className="courier-hero-icon" aria-hidden="true">
          <Package size={43} />
        </span>
      </div>
      <Panel className="courier-task-filters courier-pickup-filters">
        <div
          className="courier-date-shortcuts"
          role="group"
          aria-label="自取状态筛选"
        >
          <Button
            variant={status === "READY_FOR_PICKUP" ? "" : "secondary"}
            aria-pressed={status === "READY_FOR_PICKUP"}
            onClick={() => changeFilter("status", "")}
          >
            待自取
          </Button>
          <Button
            variant={status === "PICKED_UP" ? "" : "secondary"}
            aria-pressed={status === "PICKED_UP"}
            onClick={() => changeFilter("status", "PICKED_UP")}
          >
            已领取
          </Button>
        </div>
        <Field label="搜索提取码">
          <input
            type="search"
            autoComplete="off"
            maxLength={24}
            value={search}
            onChange={(event) => changeFilter("q", event.target.value)}
          />
        </Field>
      </Panel>
      <PickupQueue
        key={`${generation}:${query}`}
        query={query}
        status={status}
        search={search.trim()}
      />
    </div>
  );
}

function PickupQueue({
  query,
  status,
  search,
}: {
  query: URLSearchParams;
  status: PickupStatus;
  search: string;
}) {
  const { setData, toast } = useStore();
  const resource = useGrowthResource<PickupPage>(`/courier/pickups?${query}`);
  const [additional, setAdditional] = useState<PickupPage | null>(null);
  const [confirmed, setConfirmed] = useState<Set<string>>(() => new Set());
  const [target, setTarget] = useState<PickupOrder | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [saveError, setSaveError] = useState("");
  const lock = useRef(false);
  const items = new Map<string, PickupOrder>();
  for (const item of [
    ...(resource.data?.items ?? []),
    ...(additional?.items ?? []),
  ]) {
    if (
      item.status === status &&
      item.pickupCode.toLowerCase().includes(search.toLowerCase()) &&
      !confirmed.has(item.id)
    )
      items.set(item.id, item);
  }
  const cursor = (additional ?? resource.data)?.nextCursor;
  const counts = resource.data?.counts;
  const reload = () => {
    setAdditional(null);
    setQueueError("");
    void resource.reload();
  };
  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    setQueueError("");
    setLoadingMore(true);
    const next = new URLSearchParams(query);
    next.set("cursor", cursor);
    try {
      const page = await growthRequest<PickupPage>(`/courier/pickups?${next}`);
      setAdditional((previous) => ({
        ...page,
        items: [...(previous?.items ?? []), ...page.items],
      }));
    } catch (cause) {
      setQueueError(
        cause instanceof Error
          ? cause.message
          : "暂时无法读取更多自取订单，请重试。",
      );
    } finally {
      setLoadingMore(false);
    }
  };
  const confirm = async () => {
    if (!target || lock.current) return;
    lock.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const result = await growthRequest<PickupOrder>(
        `/courier/pickups/${encodeURIComponent(target.id)}/confirm`,
        {
          method: "POST",
          body: { expectedVersion: target.version },
        },
      );
      if (DEMO) {
        setData((previous) => ({
          ...previous,
          orders: previous.orders.map((order) =>
            order.id === result.id
              ? {
                  ...order,
                  status: result.status,
                  version: result.version,
                  history: [
                    {
                      title: "自取完成",
                      description: "配送工作台已登记领取",
                      time: result.pickedUpAt ?? new Date().toISOString(),
                    },
                    ...order.history,
                  ],
                }
              : order,
          ),
        }));
      }
      setConfirmed((previous) => new Set([...previous, result.id]));
      setTarget(null);
      void resource.reload();
      toast("已登记领取完成");
    } catch (cause) {
      setSaveError(
        cause instanceof Error
          ? cause.message
          : "登记结果待核实，请刷新订单后再试。",
      );
    } finally {
      lock.current = false;
      setSaving(false);
    }
  };
  return (
    <>
      {!resource.hasData && resource.error && (
        <Panel>
          <ErrorState message={resource.error} retry={reload} />
        </Panel>
      )}
      {resource.hasData && (
        <RefreshStatus
          loading={resource.refreshing}
          error={resource.error || undefined}
          retry={reload}
        />
      )}
      {resource.loading && (
        <Panel>
          <ResourceSkeleton variant="cards" />
        </Panel>
      )}
      {counts && (
        <div className="courier-stat-row">
          <div>
            <strong>{counts.ready}</strong>
            <span>待自取</span>
          </div>
          <div>
            <strong>{counts.pickedUp}</strong>
            <span>已领取</span>
          </div>
          <div>
            <strong>{counts.ready + counts.pickedUp}</strong>
            <span>自取订单</span>
          </div>
        </div>
      )}
      {[...items.values()].map((order) => (
        <PickupTaskCard
          key={order.id}
          order={order}
          onConfirm={() => {
            setSaveError("");
            setTarget(order);
          }}
        />
      ))}
      {resource.hasData && !items.size && !cursor && (
        <Panel>
          <Empty
            title={
              search
                ? "没有找到匹配的自取订单"
                : status === "READY_FOR_PICKUP"
                  ? "暂无待自取订单"
                  : "暂无领取记录"
            }
            text={
              search
                ? "请核对提取码后再试。"
                : status === "READY_FOR_PICKUP"
                  ? "装袋完成的自取订单会出现在这里。"
                  : "完成登记后可在这里查看。"
            }
          />
        </Panel>
      )}
      {queueError && (
        <Notice type="error" reveal>
          {queueError}
        </Notice>
      )}
      {cursor && (
        <Button
          variant="secondary"
          className="full"
          busy={loadingMore}
          onClick={() => void loadMore()}
        >
          加载更多
        </Button>
      )}
      {target && (
        <Modal
          title="登记已领取"
          onClose={() => {
            if (!saving) setTarget(null);
          }}
        >
          <p>
            确认提取码为 <strong>{target.pickupCode}</strong>{" "}
            的资料已取走？登记后，客户和管理端都会显示「已领取」。
          </p>
          {saveError && (
            <Notice type="error" reveal>
              {saveError}
              <div className="button-row">
                <Button
                  variant="secondary"
                  onClick={() => {
                    setTarget(null);
                    reload();
                  }}
                >
                  刷新自取订单
                </Button>
              </div>
            </Notice>
          )}
          <div className="button-row">
            <Button
              variant="secondary"
              disabled={saving}
              onClick={() => setTarget(null)}
            >
              返回
            </Button>
            <Button busy={saving} onClick={() => void confirm()}>
              确认已领取
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
