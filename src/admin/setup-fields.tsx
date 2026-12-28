import { useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { Field, Button, Notice } from "../components/ui";
import { NativeFilePicker } from "../components/native-file-picker";
import { NumberInput } from "../components/number-input";
import { SERVICE_PRICES } from "../lib/service-prices";
import { request } from "../lib/api";
import { assetContentPath } from "../v1/admin-api";
import { getIdentityGeneration } from "../growth/client";
import { AssetUpload, qrUploadFile } from "./image-upload";
import { PickupPhoto } from "./fulfillment-settings";
import { MailSettingsPage } from "./growth/mail";
import type { Setup, Step } from "./setup";

const limits = {
  maxFiles: ["单笔文件数", 100],
  maxMb: ["每个文件（MB）", 200],
  maxOrderMb: ["单笔大小（MB）", 2000],
  maxCopies: ["每段份数", 1000],
  maxPages: ["每个文件页数", 10000],
  maxExpandedPages: ["展开后总页数", 100000],
  maxFinalMb: ["最终文件（MB）", 2000],
  maxPixels: ["图片像素", 100000000],
} as const;
const pauses = {
  newOrders: "暂停新订单",
  fileProcessing: "暂停文件处理",
  production: "暂停生产",
  delivery: "暂停配送",
};
const edges = { left: "左", right: "右", top: "上", bottom: "下" };
function keys<T extends object>(obj: T) {
  return Object.keys(obj) as (keyof T)[];
}
function patch<T extends { version: number }>({ version, ...fields }: T) {
  return { expectedVersion: version, ...fields };
}

export function useStepDraft(data: Setup) {
  const sections = data.sections as Required<Setup["sections"]>;
  const [contact, setContact] = useState(sections.contact);
  const [announcement, setAnnouncement] = useState(
    sections.announcement.announcement || "",
  );
  const [prices, setPrices] = useState(sections.prices);
  const [services, setServices] = useState(sections.services);
  const [workflow, setWorkflow] = useState(sections.workflow);
  const [photo, setPhoto] = useState(sections.photo);
  const [fulfillment, setFulfillment] = useState(sections.fulfillment);
  const [enabled, setEnabled] = useState(() =>
    Object.fromEntries(
      SERVICE_PRICES.map(({ key }) => [
        key,
        key === "photo" ? !!services.photoEnabled : prices[key] != null,
      ]),
    ),
  );
  function payload(step: Step) {
    switch (step) {
      case "contact":
        return {
          step,
          contact: patch(contact),
          announcement: {
            expectedVersion: sections.announcement.version,
            announcement,
          },
        };
      case "prices": {
        const values = Object.fromEntries(
          SERVICE_PRICES.filter((p) => p.key !== "delivery").map(
            ({ key, label }) => {
              if (enabled[key] && prices[key] == null)
                throw new Error("请填写" + label + "单价，或取消勾选。");
              return [key, enabled[key] ? prices[key] : null];
            },
          ),
        );
        return {
          step,
          prices: { expectedVersion: prices.version, ...values },
          services: {
            expectedVersion: services.version,
            bindingLimits: services.bindingLimits,
            photoEnabled: enabled.photo,
            photoCalibrated: !!services.photoCalibrated,
            formats: services.formats,
          },
        };
      }
      case "rules": {
        if (
          !workflow.unpaidTimeoutMinutes ||
          workflow.unpaidTimeoutMinutes < 5 ||
          workflow.unpaidTimeoutMinutes > 10080
        )
          throw new Error("请填写 5 至 10080 分钟的待付款期限。");
        const entries = keys(limits).map((key) => {
          const value = services[key];
          if (
            value == null ||
            value < 1 ||
            value > limits[key][1] ||
            !Number.isInteger(value)
          )
            throw new Error(
              limits[key][0] + "须为 1 至 " + limits[key][1] + " 的整数。",
            );
          return [key, value];
        });
        return {
          step,
          services: {
            expectedVersion: services.version,
            ...Object.fromEntries(entries),
          },
          photo: patch(photo),
          workflow: {
            expectedVersion: workflow.version,
            unpaidTimeoutMinutes: workflow.unpaidTimeoutMinutes,
            orderIdentificationEnabled: workflow.orderIdentificationEnabled,
            pauses: workflow.pauses,
          },
        };
      }
      case "pickup": {
        const { pickupAvailable, pickup, ...modes } = fulfillment;
        const { photoUrl, ...point } = pickup;
        if (!modes.pickupEnabled && !modes.deliveryEnabled)
          throw new Error("请至少开启一种领取方式。");
        if (modes.pickupEnabled && !point.address.trim())
          throw new Error("请填写详细自取地址。");
        if (modes.deliveryEnabled && prices.delivery == null)
          throw new Error("请填写每单配送费，免费请填 0。");
        return {
          step,
          fulfillment: { ...patch(modes), pickup: point },
          prices: {
            expectedVersion: prices.version,
            delivery: prices.delivery,
          },
        };
      }
      default:
        return { step };
    }
  }
  return {
    payload,
    contact,
    setContact,
    announcement,
    setAnnouncement,
    prices,
    setPrices,
    services,
    setServices,
    workflow,
    setWorkflow,
    photo,
    setPhoto,
    fulfillment,
    setFulfillment,
    enabled,
    setEnabled,
  };
}

type Props = {
  step: Step;
  draft: ReturnType<typeof useStepDraft>;
  setUploading: (value: boolean) => void;
  edit: (editor: string) => void;
  disabled: boolean;
};
function Toggle({
  checked,
  label,
  change,
}: {
  checked: boolean;
  label: string;
  change: (value: boolean) => void;
}) {
  return (
    <label className="setup-toggle">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => change(e.target.checked)}
      />
      {label}
    </label>
  );
}
function QR({
  url,
  onBusy,
  change,
  disabled,
}: {
  url: string;
  onBusy: Props["setUploading"];
  change: (url: string) => void;
  disabled: boolean;
}) {
  const upload = useRef(new AssetUpload(getIdentityGeneration));
  const [error, setError] = useState("");
  useEffect(() => {
    const current = upload.current;
    return () => current.cancel();
  }, []);
  function pick(files: FileList) {
    setError("");
    void upload.current.run(
      async (options) => {
        const body = new FormData();
        body.append("purpose", "PUBLIC_WECHAT_QR");
        body.append("file", qrUploadFile(Array.from(files)));
        const result = await request<{ assetId: string }>("/assets", {
          ...options,
          method: "POST",
          body,
        });
        return { url: assetContentPath(result.assetId) };
      },
      (state) => onBusy(state.busy),
      change,
      (e) => setError((e as Error).message),
    );
  }
  return (
    <div className="setup-stack">
      {url && (
        <>
          <img src={url} width="116" alt="微信二维码" />
          <Button variant="secondary" onClick={() => change("")}>
            移除二维码
          </Button>
        </>
      )}
      <NativeFilePicker
        className="btn secondary"
        label="上传微信二维码"
        accept="image/jpeg,image/png,image/webp"
        disabled={disabled}
        onFiles={pick}
      >
        <Upload size={16} />
        上传微信二维码
      </NativeFilePicker>
      {error && (
        <Notice type="error" reveal>
          {error}
        </Notice>
      )}
    </div>
  );
}

export function StepFields({
  step,
  draft,
  setUploading,
  edit,
  disabled,
}: Props) {
  const {
    contact,
    setContact,
    announcement,
    setAnnouncement,
    prices,
    setPrices,
    services,
    setServices,
    workflow,
    setWorkflow,
    photo,
    setPhoto,
    fulfillment,
    setFulfillment,
    enabled,
    setEnabled,
  } = draft;
  const point = fulfillment.pickup;
  const amount = ({ label, key, unit }: (typeof SERVICE_PRICES)[number]) => (
    <Field label={label + "（元 / " + unit + "）"}>
      <NumberInput
        asAmount
        scale={100}
        value={prices[key]}
        placeholder="未配置"
        onValueChange={(value) => setPrices({ ...prices, [key]: value })}
      />
    </Field>
  );
  if (step === "contact")
    return (
      <div className="setup-stack">
        <p>
          以下信息将在营业后公开。请填写名称，并至少提供微信号、电话或二维码中的一项。
        </p>
        <div className="setup-pair">
          {(
            [
              ["serviceName", "服务名称（必填）"],
              ["displayName", "联系人或展示名称（必填）"],
              ["wechat", "微信号"],
              ["phone", "联系电话"],
            ] as const
          ).map(([field, label]) => (
            <Field key={field} label={label}>
              <input
                type={field === "phone" ? "tel" : "text"}
                maxLength={field === "phone" ? 32 : 120}
                value={contact[field] || ""}
                onChange={(e) =>
                  setContact({ ...contact, [field]: e.target.value })
                }
              />
            </Field>
          ))}
        </div>
        <QR
          url={contact.qrUrl || ""}
          onBusy={setUploading}
          disabled={disabled}
          change={(qrUrl) => setContact((c) => ({ ...c, qrUrl }))}
        />
        <Field label="付款指引（选填）">
          <textarea
            rows={2}
            maxLength={1000}
            value={contact.guide || ""}
            onChange={(e) => setContact({ ...contact, guide: e.target.value })}
          />
        </Field>
        <Field label="公告（选填）">
          <textarea
            rows={2}
            maxLength={3000}
            value={announcement}
            onChange={(e) => setAnnouncement(e.target.value)}
          />
        </Field>
      </div>
    );
  if (step === "prices")
    return (
      <div className="setup-stack">
        <p>
          至少开启一种 A4
          单面。双面按实体纸张计价，单页按同色单面计价。空白表示未配置，填 0
          表示免费。
        </p>
        {!services.formats?.includes("pdf") && (
          <Toggle
            checked={false}
            label="允许 PDF（必填）"
            change={() =>
              setServices({
                ...services,
                formats: [...(services.formats || []), "pdf"],
              })
            }
          />
        )}
        <div className="setup-pair">
          {SERVICE_PRICES.filter((item) => item.key !== "delivery").map(
            (item) => {
              const { key, label } = item;
              const binding = key.toUpperCase();
              return (
                <div
                  className={"setup-option" + (enabled[key] ? " chosen" : "")}
                  key={key}
                >
                  <Toggle
                    label={label}
                    checked={enabled[key]}
                    change={(value) => setEnabled({ ...enabled, [key]: value })}
                  />
                  {enabled[key] && (
                    <>
                      {amount(item)}
                      {key === "photo" && (
                        <Toggle
                          label="已完成照片纸实机校准"
                          checked={!!services.photoCalibrated}
                          change={(photoCalibrated) =>
                            setServices({ ...services, photoCalibrated })
                          }
                        />
                      )}
                      {(key === "side" || key === "corner") && (
                        <Field label="每册上限（张）">
                          <NumberInput
                            min={2}
                            value={services.bindingLimits?.[binding]}
                            onValueChange={(v) =>
                              setServices({
                                ...services,
                                bindingLimits: {
                                  ...services.bindingLimits,
                                  [binding]: v,
                                },
                              })
                            }
                          />
                        </Field>
                      )}
                    </>
                  )}
                </div>
              );
            },
          )}
        </div>
      </div>
    );
  if (step === "rules")
    return (
      <div className="setup-stack">
        <Field
          label="待付款自动关闭时间（必填，分钟）"
          hint="5 至 10080 分钟。超时仍未确认收款的订单将自动关闭，并释放预留优惠。"
        >
          <NumberInput
            value={workflow.unpaidTimeoutMinutes}
            min={5}
            max={10080}
            onValueChange={(unpaidTimeoutMinutes) =>
              setWorkflow({ ...workflow, unpaidTimeoutMinutes })
            }
          />
        </Field>
        <details className="setup-details">
          <summary>高级设置 · 上传限制、打印边距与识别页</summary>
          <div className="setup-pair">
            {keys(limits).map((key) => (
              <Field label={limits[key][0]} key={key}>
                <NumberInput
                  min={1}
                  max={limits[key][1]}
                  value={services[key]}
                  onValueChange={(v) => setServices({ ...services, [key]: v })}
                />
              </Field>
            ))}
          </div>
          {(["a4Margins", "margins"] as const).map((type) => (
            <div key={type}>
              <h3>{type === "a4Margins" ? "A4" : "照片纸"}边距（毫米）</h3>
              <div className="setup-pair">
                {keys(edges).map((edge) => (
                  <Field key={edge} label={edges[edge]}>
                    <NumberInput
                      min={0}
                      max={100}
                      step="any"
                      value={photo[type]?.[edge]}
                      onValueChange={(v) =>
                        setPhoto({
                          ...photo,
                          [type]: { ...photo[type], [edge]: v },
                        })
                      }
                    />
                  </Field>
                ))}
              </div>
            </div>
          ))}
          <Toggle
            label="打印订单识别页（可选）"
            checked={!!workflow.orderIdentificationEnabled}
            change={(orderIdentificationEnabled) =>
              setWorkflow({ ...workflow, orderIdentificationEnabled })
            }
          />
        </details>
        <details className="setup-details">
          <summary>手动暂停项</summary>
          <p>勾选表示暂停。开启营业不会自动取消这些选择。</p>
          {keys(pauses).map((key) => (
            <Toggle
              key={key}
              label={pauses[key]}
              checked={!!workflow.pauses?.[key]}
              change={(v) =>
                setWorkflow({
                  ...workflow,
                  pauses: { ...workflow.pauses!, [key]: v },
                })
              }
            />
          ))}
        </details>
      </div>
    );
  if (step === "pickup")
    return (
      <div className="setup-stack">
        <p>至少选择一种方式。仅自取无需配置校区地图或配送时段。</p>
        <div className="setup-option">
          <Toggle
            label="到店自取"
            checked={fulfillment.pickupEnabled}
            change={(pickupEnabled) =>
              setFulfillment({ ...fulfillment, pickupEnabled })
            }
          />
          {fulfillment.pickupEnabled && (
            <>
              <Field label="详细自取地址（必填）">
                <textarea
                  rows={2}
                  maxLength={150}
                  value={point.address}
                  onChange={(e) =>
                    setFulfillment({
                      ...fulfillment,
                      pickup: { ...point, address: e.target.value },
                    })
                  }
                />
              </Field>
              <Field label="自取时间（选填）">
                <input
                  value={point.hours}
                  maxLength={90}
                  onChange={(e) =>
                    setFulfillment({
                      ...fulfillment,
                      pickup: { ...point, hours: e.target.value },
                    })
                  }
                />
              </Field>
              <PickupPhoto
                disabled={disabled}
                pickup={{
                  ...point,
                  locationId: point.locationId ?? null,
                  photoAssetId: point.photoAssetId ?? null,
                }}
                onBusy={setUploading}
                onChange={(patch) =>
                  setFulfillment((f) => ({
                    ...f,
                    pickup: { ...f.pickup, ...patch },
                  }))
                }
              />
            </>
          )}
        </div>
        <div className="setup-option">
          <Toggle
            label="配送到楼栋"
            checked={fulfillment.deliveryEnabled}
            change={(deliveryEnabled) =>
              setFulfillment({ ...fulfillment, deliveryEnabled })
            }
          />
          {fulfillment.deliveryEnabled && (
            <>
              {amount(SERVICE_PRICES.find((item) => item.key === "delivery")!)}
              <p>
                按订单收费，免费填
                0。先开放校区选点并发布可用楼栋，再为同一校区添加时段。
              </p>
              <div className="setup-actions">
                <Button
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => edit("map")}
                >
                  保存并设置校区
                </Button>
                <Button
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => edit("slots")}
                >
                  保存并安排时段
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  return (
    <div className="setup-stack">
      <p>
        可选。跳过后仍可接游客订单，但未配置 SMTP
        时，新注册验证和找回密码将受限。
      </p>
      <details className="setup-details">
        <summary>配置 SMTP 与测试邮件</summary>
        <p>请在下方单独保存邮件设置。仅点击测试发送后才会发信。</p>
        <MailSettingsPage />
      </details>
    </div>
  );
}
