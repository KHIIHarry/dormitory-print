import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { DisclosureContent } from "../components/disclosure-content";
import { Panel, PriceRows } from "../components/ui";
import { money } from "../lib/api";
import { formatDisplayTime } from "../lib/display-format";
import type { Order } from "../lib/types";
import "./order-fees.css";

export function OrderFeeSnapshot({
  order,
}: {
  order: Pick<Order, "totalCents" | "quote" | "settlement">;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const { totalCents, quote, settlement } = order;
  const difference = settlement ? settlement.cashReceivedCents - totalCents : 0;

  return (
    <Panel className="order-fee-snapshot">
      <h2 className="order-fee-heading" aria-labelledby={`${id}-title`}>
        <button
          type="button"
          className="order-fee-toggle"
          aria-expanded={expanded}
          aria-controls={`${id}-details`}
          onClick={() => setExpanded((open) => !open)}
        >
          <span id={`${id}-title`}>费用快照</span>
          <span className="order-fee-total">
            <span>合计应付</span>
            <strong>{money(quote?.totalCents ?? totalCents)}</strong>
          </span>
          <span className="order-fee-toggle-icon" aria-hidden="true">
            <ChevronDown className="disclosure-chevron" size={20} />
          </span>
        </button>
      </h2>
      <DisclosureContent id={`${id}-details`} expanded={expanded}>
        <div className="order-fee-breakdown">
          <PriceRows total={totalCents} quote={quote} showTotal={false} />
          <p className="form-hint">历史订单金额不会随新价目修改。</p>
          {settlement && (
            <dl className="detail-dl">
              <div>
                <dt>实际收款</dt>
                <dd className="amount">
                  {money(settlement.cashReceivedCents)}
                </dd>
              </div>
              <div>
                <dt>差额</dt>
                <dd>
                  <span
                    className={
                      difference > 0
                        ? "green-text"
                        : difference < 0
                          ? "red-text"
                          : undefined
                    }
                  >
                    {difference > 0 ? "+" : difference < 0 ? "-" : ""}
                    {money(Math.abs(difference))}
                  </span>
                </dd>
              </div>
              <div>
                <dt>收款确认时间</dt>
                <dd>{formatDisplayTime(settlement.confirmedAt)}</dd>
              </div>
              {settlement.note && (
                <div>
                  <dt>收款备注</dt>
                  <dd>{settlement.note}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </DisclosureContent>
    </Panel>
  );
}
