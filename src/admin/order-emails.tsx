import { useState } from "react";
import { Button, Field, Modal, Notice, Panel } from "../components/ui";
import { formatDisplayTime } from "../lib/display-format";
import type { Order, OrderEmail } from "../lib/types";

type DeliveryNoticeView = NonNullable<Order["deliveryNotices"]>[number];
type EmailRow = Omit<OrderEmail, "message"> & {
  message?: string;
  notice?: DeliveryNoticeView;
};

const mailNames: Record<string, string> = {
  PAYMENT_SUCCESS: "支付成功",
  ORDER_CREATED: "下单确认",
  ORDER_STATUS_UPDATED: "订单状态通知",
  ORDER_DELIVERED: "送达通知",
  DELIVERY_UPDATED: "配送变更通知",
  PICKUP_READY: "可自取通知",
  ADMIN_ORDER_CREATED: "后台下单通知",
};

const mailStatuses: Record<string, string> = {
  QUEUED: "等待发送",
  RETRY: "发送失败，后台将自动重试",
  RETRY_PENDING: "发送失败，后台将自动重试",
  SMTP_ACCEPTED: "SMTP 已接收",
  FAILED: "发送失败",
  EXPIRED: "邮件内容已过期，未发送",
  UNKNOWN: "发送结果未知，请人工核实",
  NO_EMAIL: "无有效邮箱，需人工联系",
  CANCELLED: "发送已取消",
  ENQUEUE_FAILED: "入队失败",
};

function deliveryNoticeStatus(notice: DeliveryNoticeView) {
  if (notice.status === "ACCEPTED") return "SMTP_ACCEPTED";
  if (notice.status !== "PENDING") return notice.status;
  return !notice.emailJobId && notice.lastError ? "ENQUEUE_FAILED" : "QUEUED";
}

function orderEmailRows(
  emails: OrderEmail[],
  notices: DeliveryNoticeView[],
): EmailRow[] {
  const jobs = new Set(emails.map((email) => email.id));
  const linkedNotices = new Map(
    notices.map((notice) => [notice.emailJobId, notice]),
  );
  return [
    ...emails.map((email) => ({
      ...email,
      notice: linkedNotices.get(email.id),
    })),
    ...notices
      .filter((notice) => !notice.emailJobId || !jobs.has(notice.emailJobId))
      .map((notice) => ({
        id: notice.id,
        templateKey: notice.kind || "DELIVERY_UPDATED",
        status: deliveryNoticeStatus(notice),
        attempts: notice.attempts,
        errorClass: notice.lastError,
        createdAt: notice.createdAt,
        notice,
      })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function OrderEmailPanel({
  emails = [],
  notices,
  canRetry,
  canRetryWithoutEmail = true,
  onRetry,
}: {
  emails?: OrderEmail[];
  notices: DeliveryNoticeView[];
  canRetry: boolean;
  canRetryWithoutEmail?: boolean;
  onRetry: (notice: DeliveryNoticeView, reason: string) => Promise<void>;
}) {
  const [target, setTarget] = useState<DeliveryNoticeView | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const rows = orderEmailRows(emails, notices);
  const accepted = rows.find((row) => row.status === "SMTP_ACCEPTED");
  const groups = [
    {
      title: "客户邮件",
      rows: rows.filter((row) => row.templateKey !== "ADMIN_ORDER_CREATED"),
    },
    {
      title: "后台邮件",
      rows: rows.filter((row) => row.templateKey === "ADMIN_ORDER_CREATED"),
    },
  ];

  const retry = async () => {
    if (!target || busy) return;
    if (!reason.trim()) {
      setError("请填写重试原因");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onRetry(target, reason.trim());
      setTarget(null);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="订单邮件状态">
      {!rows.length && <p className="muted">暂无邮件记录</p>}
      {accepted && (
        <p className="form-hint">
          {accepted.message || "SMTP 服务器已接受，不代表已送达收件箱"}
        </p>
      )}
      {groups
        .filter((group) => group.rows.length > 0)
        .map((group) => (
          <section
            key={group.title}
            className="order-email-group"
            aria-label={group.title}
          >
            <h3>{group.title}</h3>
            {group.rows.map((row) => {
              const notice = row.notice;
              const retryable =
                canRetry &&
                notice &&
                ((row.status === "ENQUEUE_FAILED" &&
                  deliveryNoticeStatus(notice) === "ENQUEUE_FAILED") ||
                  (["FAILED", "EXPIRED"].includes(row.status) &&
                    ["FAILED", "EXPIRED"].includes(notice.status)) ||
                  (canRetryWithoutEmail &&
                    row.status === "NO_EMAIL" &&
                    notice.status === "NO_EMAIL"));
              const timestamp = row.acceptedAt || row.createdAt;
              return (
                <div key={row.id} className="delivery-mail-notice">
                  <div className="order-email-row-heading">
                    <strong>
                      {mailNames[row.templateKey] || row.templateKey}
                    </strong>
                    <span
                      className="order-email-state"
                      data-status={row.status}
                    >
                      {row.status === "NO_EMAIL" && retryable
                        ? "上次未找到有效邮箱"
                        : mailStatuses[row.status] || row.status}
                    </span>
                  </div>
                  <p className="muted order-email-meta">
                    {row.recipientMasked && <span>{row.recipientMasked}</span>}
                    <time dateTime={timestamp}>
                      {formatDisplayTime(timestamp)}
                    </time>
                    {!!row.attempts && <span>尝试 {row.attempts} 次</span>}
                  </p>
                  {row.templateKey === "PICKUP_READY" && row.status === "NO_EMAIL" ? (
                    <p className="muted">暂无已验证邮箱。客户仍可在订单页查看领取状态。</p>
                  ) : row.errorClass && (
                    <p className="muted">原因：{row.errorClass}</p>
                  )}
                  {retryable && (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setTarget(notice);
                        setReason("");
                        setError("");
                      }}
                    >
                      重试通知
                    </Button>
                  )}
                </div>
              );
            })}
          </section>
        ))}
      {target && (
        <Modal
          className="delivery-notice-retry-dialog"
          title={target.kind === "PICKUP_READY" ? "重试可自取通知" : "重试配送通知"}
          onClose={() => {
            if (!busy) setTarget(null);
          }}
        >
          <Notice>重试会使用原通知记录。结果未知的邮件需先人工核实。</Notice>
          {error && <Notice type="error">{error}</Notice>}
          <Field label="重试原因">
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
          <Button busy={busy} onClick={() => void retry()}>
            确认重试
          </Button>
        </Modal>
      )}
    </Panel>
  );
}
