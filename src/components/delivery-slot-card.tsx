const cutoffFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

type SlotCardDetailsProps = {
  slot: {
    date: string;
    weekday?: string | null;
    name: string;
    start: string;
    end: string;
    cutoffAt?: string | null;
  };
};

export function SlotCardDetails({ slot }: SlotCardDetailsProps) {
  return (
    <>
      <span>
        {slot.date.slice(5).replace("-", "月")}日
        {slot.weekday && ` · ${slot.weekday}`}
      </span>
      <b>{slot.name}</b>
      <small>
        {slot.start} – {slot.end}
      </small>
      {slot.cutoffAt && (
        <small>截单 {cutoffFormatter.format(new Date(slot.cutoffAt))}</small>
      )}
    </>
  );
}
