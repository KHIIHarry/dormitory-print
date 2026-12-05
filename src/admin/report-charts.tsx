import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
} from "react";
import "./report-charts.css";

type ChartLayers = { bars: boolean; line: boolean };
const defaultLayers: ChartLayers = { bars: true, line: true };
const layerStorageKey = "dormprint-report-chart-layers";
const layerListeners = new Set<() => void>();
let currentLayers: ChartLayers | undefined;

function getChartLayers() {
  if (currentLayers) return currentLayers;
  try {
    const stored = sessionStorage.getItem(layerStorageKey);
    if (stored) {
      const { bars, line } = JSON.parse(stored);
      if (typeof bars === "boolean" && typeof line === "boolean") {
        currentLayers = { bars, line };
        return currentLayers;
      }
    }
  } catch {
    // Keep the shared preference in memory when session storage is unavailable.
  }
  currentLayers = defaultLayers;
  return currentLayers;
}

function subscribeToChartLayers(listener: () => void) {
  layerListeners.add(listener);
  return () => {
    layerListeners.delete(listener);
  };
}

function setChartLayer(layer: keyof ChartLayers, checked: boolean) {
  currentLayers = { ...getChartLayers(), [layer]: checked };
  try {
    sessionStorage.setItem(layerStorageKey, JSON.stringify(currentLayers));
  } catch {
    // The in-memory preference still applies for this tab.
  }
  layerListeners.forEach((listener) => listener());
}

const palette = ["#a85732", "#3f715e", "#546f89", "#78617d"];
const negativeColor = "#a53b49";
const integer = new Intl.NumberFormat("zh-CN");
const percent = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const axisNumber = new Intl.NumberFormat("zh-CN", {
  notation: "compact",
  maximumFractionDigits: 3,
});

type TrendRow = {
  key: string;
  label: string;
  title: string;
  values: readonly (number | null)[];
};

type TrendSeries = { label: string; color?: string };

type TrendProps = {
  title: string;
  description?: string;
  unit?: string;
  format: (value: number) => string;
  rows: readonly TrendRow[];
  series: readonly TrendSeries[];
  stacked?: boolean;
  onDrill?: (key: string) => void;
  drillLabel?: string;
};

function knownValue(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function chartTicks(values: readonly number[]) {
  const lower = Math.min(0, ...values);
  const upper = Math.max(0, ...values);
  if (lower === upper) return [0, 1];

  const approximate = (upper - lower) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(approximate));
  const step =
    ([1, 2, 2.5, 5, 10].find((value) => value * magnitude >= approximate) ??
      10) * magnitude;
  const start = Math.floor(lower / step);
  const end = Math.ceil(upper / step);
  return Array.from(
    { length: end - start + 1 },
    (_, index) => (start + index) * step,
  );
}

type LinePoint = { x: number; y: number } | null;

function linePath(points: readonly LinePoint[]) {
  return points
    .map((point, index) => {
      if (!point) return "";
      return `${points[index - 1] ? "L" : "M"}${point.x},${point.y}`;
    })
    .join(" ");
}

export function ReportTrend({
  title,
  description,
  unit,
  format,
  rows,
  series,
  stacked = false,
  onDrill,
  drillLabel = "查看所选期间",
}: TrendProps) {
  const headingId = useId();
  const layers = useSyncExternalStore(
    subscribeToChartLayers,
    getChartLayers,
    () => defaultLayers,
  );
  const [pointKey, setPointKey] = useState<string>();
  const [plotWidth, setPlotWidth] = useState(320);
  const plot = useRef<HTMLDivElement>(null);
  const showPlot = (layers.bars || layers.line) && rows.length > 0;

  useEffect(() => {
    const element = plot.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setPlotWidth(element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [showPlot]);

  const data = rows.map((row) =>
    series.map((_, index) => knownValue(row.values[index])),
  );
  const totals = data.map((values) => {
    if (values.some((value) => value === null)) return null;
    return values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  });
  const rowIndex = rows.findIndex((row) => row.key === pointKey);
  const selectedIndex = rowIndex < 0 ? rows.length - 1 : rowIndex;
  const selected = rows[selectedIndex];
  const paletteFor = (index: number) =>
    series[index]?.color ?? palette[index % palette.length];
  const describe = (value: number | null) =>
    value === null ? "暂无数据" : format(value);
  const select = (index: number) => {
    const row = rows[index];
    if (row) setPointKey(row.key);
  };

  const scaleValues =
    stacked && layers.bars
      ? data.flatMap((values) => [
          values.reduce<number>(
            (sum, value) => sum + Math.max(0, value ?? 0),
            0,
          ),
          values.reduce<number>(
            (sum, value) => sum + Math.min(0, value ?? 0),
            0,
          ),
        ])
      : (stacked ? totals : data.flat()).filter(
          (value): value is number => value !== null,
        );
  const ticks = chartTicks(scaleValues);
  const height = 164;
  const labelWidth = Math.max(
    ...ticks.map((tick) =>
      Array.from(axisNumber.format(tick)).reduce(
        (width, character) =>
          width + (character.codePointAt(0)! < 128 ? 7.5 : 12),
        0,
      ),
    ),
  );
  const left = Math.max(plotWidth < 360 ? 39 : 48, labelWidth + 8);
  const right = plotWidth - 9;
  const top = 12;
  const bottom = 140;
  const band = Math.max(1, right - left) / Math.max(1, rows.length);
  const barStep = Math.min(
    24,
    (band * 0.8) / Math.max(1, stacked ? 1 : series.length),
  );
  const barWidth = Math.max(0.5, barStep - Math.min(2, barStep / 3));
  const x = (index: number) => left + (index + 0.5) * band;
  const seriesX = (index: number, item: number) =>
    x(index) + (item - (series.length - 1) / 2) * barStep;
  const min = ticks[0];
  const max = ticks[ticks.length - 1];
  const y = (value: number) =>
    bottom - ((bottom - top) * (value - min)) / (max - min);
  const labelEvery = Math.max(1, Math.ceil(40 / band));
  const labelAt = (index: number) =>
    index % labelEvery === 0 &&
    (index === 0 ||
      index === rows.length - 1 ||
      x(rows.length - 1) - x(index) >= 40);

  const plotLines = stacked
    ? [{ color: "var(--ink)", values: totals }]
    : series.map((_, item) => ({
        color: paletteFor(item),
        values: data.map((values) => values[item]),
      }));

  return (
    <section className="panel report-chart" aria-labelledby={headingId}>
      <header className="report-chart-heading">
        <div>
          <h3 id={headingId}>{title}</h3>
          {description && <p>{description}</p>}
        </div>
        <fieldset className="report-chart-choices">
          <legend>图表样式</legend>
          <div>
            <label>
              <input
                type="checkbox"
                checked={layers.bars}
                onChange={(event) =>
                  setChartLayer("bars", event.target.checked)
                }
              />
              <span>柱形图</span>
            </label>
            <label>
              <input
                type="checkbox"
                checked={layers.line}
                onChange={(event) =>
                  setChartLayer("line", event.target.checked)
                }
              />
              <span>折线图</span>
            </label>
          </div>
        </fieldset>
      </header>
      {showPlot && selected ? (
        <>
          <div className="report-chart-key">
            {unit && <span>{unit}</span>}
            {(!stacked || layers.bars) &&
              series.map(({ label }, index) => (
                <span key={label}>
                  <i
                    className="report-chart-swatch"
                    style={{ backgroundColor: paletteFor(index) }}
                  />
                  {label}
                </span>
              ))}
            {stacked && layers.line && (
              <span>
                <i className="report-chart-line-key" />
                支出合计
              </span>
            )}
          </div>
          <div className="report-chart-plot" ref={plot}>
            <svg
              viewBox={`0 0 ${plotWidth} ${height}`}
              role="img"
              aria-label={`${title}${unit ? `，${unit}` : ""}。点按图表或使用上一期和下一期按钮查看数值。`}
              onPointerMove={(event) => {
                if (event.pointerType !== "touch") return;
                const bounds = event.currentTarget.getBoundingClientRect();
                const position =
                  ((event.clientX - bounds.left) * plotWidth) / bounds.width;
                if (position >= left && position < right)
                  select(Math.floor((position - left) / band));
              }}
            >
              <rect
                x={left + selectedIndex * band}
                y={top}
                width={band}
                height={bottom - top}
                rx={3}
                className="report-chart-highlight"
              />
              {ticks.map((tick) => (
                <g key={tick}>
                  <line
                    x1={left}
                    x2={right}
                    y1={y(tick)}
                    y2={y(tick)}
                    className={
                      tick === 0
                        ? "report-chart-baseline"
                        : "report-chart-grid-line"
                    }
                  />
                  <text x={left - 5} y={y(tick)} dy="0.35em" textAnchor="end">
                    {axisNumber.format(tick)}
                  </text>
                </g>
              ))}
              {layers.bars && (
                <g data-report-bars="">
                  {data.map((values, index) => {
                    let positive = 0;
                    let negative = 0;
                    return (
                      <g key={rows[index].key}>
                        {values.map((value, item) => {
                          if (value === null || value === 0) return null;
                          const base = stacked
                            ? value < 0
                              ? negative
                              : positive
                            : 0;
                          const end = base + value;
                          if (value < 0) negative = end;
                          else positive = end;
                          const center = stacked
                            ? x(index)
                            : seriesX(index, item);
                          return (
                            <rect
                              key={item}
                              x={center - barWidth / 2}
                              y={y(Math.max(base, end))}
                              width={barWidth}
                              height={Math.abs(y(base) - y(end))}
                              rx={stacked ? 0 : Math.min(1.5, barWidth / 3)}
                              fill={
                                value < 0 ? negativeColor : paletteFor(item)
                              }
                            />
                          );
                        })}
                      </g>
                    );
                  })}
                </g>
              )}
              {layers.line && (
                <g data-report-line="" opacity={layers.bars ? 0.5 : 1}>
                  {plotLines.map(({ color, values }, item) => {
                    const points = values.map((value, index) =>
                      value === null
                        ? null
                        : {
                            x:
                              stacked || !layers.bars
                                ? x(index)
                                : seriesX(index, item),
                            y: y(value),
                          },
                    );
                    return (
                      <g key={item}>
                        <path
                          d={linePath(points)}
                          fill="none"
                          stroke={color}
                          strokeWidth={2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeDasharray={item === 1 ? "4 3" : undefined}
                        />
                        {points.map(
                          (point, index) =>
                            point &&
                            (index === selectedIndex ||
                              (!points[index - 1] && !points[index + 1])) && (
                              <circle
                                key={rows[index].key}
                                cx={point.x}
                                cy={point.y}
                                r={2.7}
                                fill={color}
                              />
                            ),
                        )}
                      </g>
                    );
                  })}
                </g>
              )}
              {rows.map((row, index) => (
                <g key={row.key}>
                  {labelAt(index) && (
                    <text
                      x={x(index)}
                      y={157}
                      textAnchor={
                        index === 0 && band < 32
                          ? "start"
                          : index === rows.length - 1 && band < 32
                            ? "end"
                            : "middle"
                      }
                    >
                      {row.label}
                    </text>
                  )}
                  <rect
                    data-report-point={row.key}
                    x={left + index * band}
                    y={0}
                    width={band}
                    height={height}
                    fill="transparent"
                    className="report-chart-hit"
                    onPointerEnter={(event) => {
                      if (event.pointerType !== "touch") select(index);
                    }}
                    onPointerDown={(event) => {
                      if (event.pointerType === "touch") select(index);
                    }}
                    onClick={() => select(index)}
                  />
                </g>
              ))}
            </svg>
          </div>
          <div className="report-chart-inspect">
            <div
              className="report-chart-reading"
              data-report-reading=""
              aria-live="polite"
            >
              <strong>{selected.title}</strong>
              <div className="report-chart-values">
                {stacked && (
                  <span>
                    支出合计 <b>{describe(totals[selectedIndex])}</b>
                  </span>
                )}
                {series.map(({ label }, index) => (
                  <span key={label}>
                    {label} <b>{describe(data[selectedIndex][index])}</b>
                  </span>
                ))}
              </div>
            </div>
            <div className="report-chart-step">
              <button
                type="button"
                aria-label="上一期"
                disabled={selectedIndex <= 0}
                onClick={() => select(selectedIndex - 1)}
              >
                <ChevronLeft size={18} strokeWidth={1.7} />
              </button>
              <button
                type="button"
                aria-label="下一期"
                disabled={selectedIndex >= rows.length - 1}
                onClick={() => select(selectedIndex + 1)}
              >
                <ChevronRight size={18} strokeWidth={1.7} />
              </button>
            </div>
          </div>
          {onDrill && (
            <div className="report-chart-drill">
              <button type="button" onClick={() => onDrill(selected.key)}>
                {drillLabel}
              </button>
            </div>
          )}
        </>
      ) : (
        <p className="report-chart-empty" role="status">
          {layers.bars || layers.line
            ? "该期间暂无数据"
            : "勾选柱形图或折线图以显示图表"}
        </p>
      )}
    </section>
  );
}

type DonutEntry = { label: string; value: number; color?: string };

function donutArc(start: number, end: number) {
  const point = (turn: number) => {
    const angle = 2 * Math.PI * turn - Math.PI / 2;
    return `${64 + 45 * Math.cos(angle)} ${64 + 45 * Math.sin(angle)}`;
  };
  return `M ${point(start)} A 45 45 0 ${end - start > 0.5 ? 1 : 0} 1 ${point(end)}`;
}

export function ReportDonut({
  title,
  entries,
  format,
}: {
  title: string;
  entries: readonly DonutEntry[];
  format: (value: number) => string;
}) {
  const headingId = useId();
  const [selectedLabel, setSelectedLabel] = useState<string>();
  const selected =
    entries.find((entry) => entry.label === selectedLabel) ?? entries[0];
  const total = entries.reduce((sum, { value }) => sum + value, 0);
  const share = (value: number) => (total > 0 ? value / total : 0);
  const amount = format(total);
  let offset = 0;

  return (
    <section className="panel report-chart" aria-labelledby={headingId}>
      <header className="report-chart-heading">
        <h3 id={headingId}>{title}</h3>
      </header>
      <div className="report-chart-donut">
        <svg
          viewBox="0 0 128 128"
          role="img"
          aria-label={`${title}，合计 ${amount}`}
        >
          <circle
            cx={64}
            cy={64}
            r={45}
            fill="none"
            stroke="var(--line)"
            strokeWidth={15}
          />
          {entries.map(({ label, value, color }, index) => {
            const arc = share(value);
            if (arc <= 0) return null;
            const start = offset;
            offset += arc;
            const segment = {
              className: "report-chart-hit",
              fill: "none",
              stroke: color ?? palette[index % palette.length],
              strokeWidth: 15,
              opacity: selected?.label === label ? 1 : 0.68,
              onPointerEnter: (event: PointerEvent<SVGElement>) => {
                if (event.pointerType !== "touch") setSelectedLabel(label);
              },
              onClick: () => setSelectedLabel(label),
            };
            return arc >= 1 ? (
              <circle key={label} cx={64} cy={64} r={45} {...segment} />
            ) : (
              <path key={label} d={donutArc(start, offset)} {...segment} />
            );
          })}
          <text
            x={64}
            y={61}
            textAnchor="middle"
            className="report-chart-donut-amount"
            textLength={amount.length > 9 ? 70 : undefined}
            lengthAdjust="spacingAndGlyphs"
          >
            {amount}
          </text>
          <text
            x={64}
            y={78}
            textAnchor="middle"
            className="report-chart-donut-total"
          >
            合计
          </text>
        </svg>
        <div className="report-chart-donut-entries">
          {entries.map(({ label, value, color }, index) => (
            <button
              key={label}
              type="button"
              aria-pressed={selected?.label === label}
              onFocus={() => setSelectedLabel(label)}
              onClick={() => setSelectedLabel(label)}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") setSelectedLabel(label);
              }}
            >
              <i
                className="report-chart-swatch"
                style={{
                  backgroundColor: color ?? palette[index % palette.length],
                }}
              />
              <span>{label}</span>
              <b>{percent.format(share(value))}</b>
            </button>
          ))}
        </div>
      </div>
      {selected && (
        <p className="report-chart-note" aria-live="polite">
          {selected.label} · <b>{format(selected.value)}</b> ·{" "}
          <b>{percent.format(share(selected.value))}</b>
        </p>
      )}
    </section>
  );
}

const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const times = ["00–08", "08–12", "12–18", "18–24"];

export function ReportHeatmap({
  rows,
}: {
  rows: readonly (readonly number[])[];
}) {
  const headingId = useId();
  const [cell, setCell] = useState<[day: number, time: number]>([0, 0]);
  const valueAt = (day: number, time: number) => rows[day]?.[time] ?? 0;
  const highest = Math.max(1, ...rows.flat());
  const read = (day: number, time: number) =>
    `${weekdays[day]} ${times[time]} 时 · ${integer.format(valueAt(day, time))} 单`;

  return (
    <section className="panel report-chart" aria-labelledby={headingId}>
      <header className="report-chart-heading">
        <div>
          <h3 id={headingId}>下单高峰</h3>
          <p>按星期和时段统计订单数</p>
        </div>
      </header>
      <div className="report-chart-heatmap">
        <span aria-hidden="true" />
        {times.map((time) => (
          <span key={time}>{time}</span>
        ))}
        {weekdays.map((weekday, day) => (
          <Fragment key={weekday}>
            <span>{weekday}</span>
            {times.map((time, index) => (
              <button
                key={time}
                type="button"
                aria-label={read(day, index)}
                aria-pressed={cell[0] === day && cell[1] === index}
                style={{
                  backgroundColor: `rgba(63, 113, 94, ${0.1 + (0.38 * valueAt(day, index)) / highest})`,
                }}
                onClick={() => setCell([day, index])}
                onFocus={() => setCell([day, index])}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") setCell([day, index]);
                }}
              >
                {integer.format(valueAt(day, index))}
              </button>
            ))}
          </Fragment>
        ))}
      </div>
      <p className="report-chart-note" aria-live="polite">
        {read(...cell)}
      </p>
    </section>
  );
}
