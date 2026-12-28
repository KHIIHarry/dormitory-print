import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Image, Save } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { CampusMap } from "../components/campus-map";
import {
  Progress,
  RefreshStatus,
  ResourceSkeleton,
} from "../components/feedback";
import { FileDropzone } from "../components/file-dropzone";
import {
  Button,
  ErrorState,
  Field,
  Modal,
  Notice,
  PageHeading,
  Panel,
} from "../components/ui";
import {
  getIdentityGeneration,
  growthRequest,
  useGrowthResource,
} from "../growth/client";
import { useIdentity } from "../growth/identity";
import { ADMIN, ApiError, DEMO, request } from "../lib/api";
import { useStore } from "../lib/store";
import type {
  Building,
  Campus,
  FulfillmentSettings,
  PickupLocation,
} from "../lib/types";
import { assetContentPath } from "../v1/admin-api";
import { AssetUpload, type AssetUploadState } from "./image-upload";
import { adminNavAllowed } from "./resources";
import "./fulfillment-settings.css";

type VersionedSettings = FulfillmentSettings & { version: number };

const settingsPath = "/admin/config/fulfillment";
const photoTypes = ["image/jpeg", "image/png", "image/webp"];
const emptyUpload = { busy: false, label: "" };
const canAcceptOrders = (settings: FulfillmentSettings) =>
  settings.acceptingOrders &&
  (settings.deliveryEnabled ||
    (settings.pickupEnabled && !!settings.pickup.address.trim()));

function SettingsSwitch({
  label,
  detail,
  checked,
  disabled,
  onChange,
  action,
}: {
  label: string;
  detail: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  action?: React.ReactNode;
}) {
  return (
    <div className="switch-row fulfillment-settings-switch">
      <div>
        <b>{label}</b>
        <p>{detail}</p>
      </div>
      <div className="fulfillment-settings-switch-actions">
        {action}
        <button
          type="button"
          role="switch"
          aria-label={label}
          aria-checked={checked}
          disabled={disabled}
          className="fulfillment-settings-switch-target"
          onClick={onChange}
        >
          <span className={`toggle ${checked ? "on" : ""}`} aria-hidden="true">
            <i />
          </span>
        </button>
      </div>
    </div>
  );
}

export function PickupPhoto({
  disabled,
  pickup,
  onChange,
  onBusy,
}: {
  disabled: boolean;
  pickup: PickupLocation;
  onChange: (patch: Partial<PickupLocation>) => void;
  onBusy: (busy: boolean) => void;
}) {
  const upload = useRef(new AssetUpload(getIdentityGeneration));
  const [state, setState] = useState<AssetUploadState>(emptyUpload);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const active = upload.current;
    return () => {
      active.cancel();
      onBusy(false);
    };
  }, [onBusy]);
  const addPhoto = (files: FileList | null) => {
    if (!files?.length || disabled || state.busy) return;
    const file = files[0];
    if (
      files.length !== 1 ||
      !photoTypes.includes(file.type) ||
      file.size > 1_000_000
    ) {
      setError("请选择一张 1 MB 以内的 JPG、PNG 或 WebP 图片。");
      return;
    }
    setError("");
    const body = new FormData();
    body.set("purpose", "PUBLIC_PICKUP_PHOTO");
    body.set("file", file);
    void upload.current.run(
      async (options) => {
        if (DEMO) {
          return growthRequest<{ assetId: string; url: string }>("/assets", {
            method: "POST",
            body,
          });
        }
        const result = await request<{ assetId: string }>("/assets", {
          method: "POST",
          body,
          ...options,
        });
        return { ...result, url: assetContentPath(result.assetId) };
      },
      (next) => {
        setState(next);
        onBusy(next.busy);
      },
      (url, { assetId }) => {
        setFileName(file.name);
        onChange({ photoAssetId: assetId, photoUrl: url });
      },
      (cause) =>
        setError(
          cause instanceof Error ? cause.message : "照片上传失败，请重试。",
        ),
    );
  };
  return (
    <div className="field fulfillment-photo-field">
      <span>现场照片（选填）</span>
      <FileDropzone
        label="现场照片（选填）"
        title={pickup.photoUrl ? fileName || "已添加现场照片" : "添加现场照片"}
        hint={pickup.photoUrl ? "点击或拖放以更换" : "点击选择或拖放照片"}
        accept={photoTypes.join(",")}
        disabled={disabled || state.busy}
        icon={<Image size={19} />}
        onFiles={addPhoto}
      />
      <small>JPG、PNG 或 WebP，最大 1 MB。</small>
      {state.busy && <Progress label={state.label} value={state.value} />}
      {error && (
        <Notice type="error" reveal>
          {error}
        </Notice>
      )}
      {pickup.photoUrl && (
        <div className="fulfillment-photo-preview">
          <img src={pickup.photoUrl} alt="自取现场照片" />
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || state.busy}
            onClick={() => {
              setFileName("");
              setError("");
              onChange({ photoAssetId: null, photoUrl: "" });
            }}
          >
            移除照片
          </Button>
        </div>
      )}
    </div>
  );
}

function PickupFields({
  pickup,
  disabled,
  onChange,
  onUploadBusy,
}: {
  pickup: PickupLocation;
  disabled: boolean;
  onChange: (patch: Partial<PickupLocation>) => void;
  onUploadBusy: (busy: boolean) => void;
}) {
  const map = useGrowthResource<{
    items: Building[];
    campuses?: Campus[];
    mapUrl?: string;
  }>("/public/map");
  const buildings =
    map.data?.items?.filter((building) => building.enabled) ?? [];
  const campuses = map.data?.campuses ?? [];
  const selectedBuilding = buildings.find(
    (building) => building.id === pickup.locationId,
  );
  const campus =
    campuses.find((entry) => entry.id === selectedBuilding?.campusId) ??
    campuses.find((entry) => entry.mapUrl);
  const points = campus
    ? buildings.filter((item) => item.campusId === campus.id)
    : buildings;
  const mapUrl = campus?.mapUrl || map.data?.mapUrl;
  const chooseLocation = (locationId: string) => {
    if (!disabled) onChange({ locationId: locationId || null });
  };
  const ungrouped = buildings.filter(
    (building) => !campuses.some((entry) => entry.id === building.campusId),
  );
  return (
    <div className="fulfillment-pickup-fields">
      <div>
        <Field label="选择楼栋（选填）">
          <select
            value={pickup.locationId || ""}
            disabled={disabled || map.loading}
            onChange={(event) => chooseLocation(event.target.value)}
          >
            <option value="">仅使用文字地址</option>
            {pickup.locationId && !selectedBuilding && (
              <option value={pickup.locationId}>当前楼栋</option>
            )}
            {campuses.map((entry) => {
              const options = buildings.filter(
                (building) => building.campusId === entry.id,
              );
              return (
                options.length > 0 && (
                  <optgroup key={entry.id} label={entry.name}>
                    {options.map((building) => (
                      <option key={building.id} value={building.id}>
                        {building.name}
                      </option>
                    ))}
                  </optgroup>
                )
              );
            })}
            {ungrouped.map((building) => (
              <option key={building.id} value={building.id}>
                {building.name}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="详细地址"
          hint="请写清校区、楼栋、楼层和具体领取位置。填写后客户才能选择自取。"
        >
          <textarea
            rows={2}
            disabled={disabled}
            maxLength={150}
            value={pickup.address}
            onChange={(event) => onChange({ address: event.target.value })}
          />
        </Field>
        <Field label="领取时间（选填）">
          <input
            disabled={disabled}
            maxLength={90}
            value={pickup.hours}
            onChange={(event) => onChange({ hours: event.target.value })}
          />
        </Field>
        <PickupPhoto
          disabled={disabled}
          pickup={pickup}
          onChange={onChange}
          onBusy={onUploadBusy}
        />
      </div>
      {mapUrl && points.length > 0 && (
        <div>
          <CampusMap
            buildings={points}
            mapUrl={mapUrl}
            value={pickup.locationId || undefined}
            onChange={chooseLocation}
          />
          <p className="form-hint">可直接在地图上选择楼栋。</p>
        </div>
      )}
    </div>
  );
}

export function FulfillmentSettingsPage() {
  const { generation } = useIdentity();
  return <FulfillmentSettingsForm key={generation} />;
}

function FulfillmentSettingsForm() {
  const { setData, toast } = useStore();
  const { staff } = useIdentity();
  const queryClient = useQueryClient();
  const resource = useGrowthResource<VersionedSettings>(settingsPath);
  const [draft, setDraft] = useState<VersionedSettings | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState<VersionedSettings | null>(null);
  const settings =
    draft ??
    (saved && (!resource.data || saved.version > resource.data.version)
      ? saved
      : resource.data);
  const accepting = settings ? canAcceptOrders(settings) : false;
  const patch = (value: Partial<VersionedSettings>) => {
    if (settings)
      setDraft((current) => ({ ...(current ?? settings), ...value }));
  };
  const patchPickup = (value: Partial<PickupLocation>) => {
    if (settings)
      setDraft((current) => {
        const baseline = current ?? settings;
        return { ...baseline, pickup: { ...baseline.pickup, ...value } };
      });
  };
  const save = async () => {
    if (!settings || saving || uploading) return;
    setSaving(true);
    setError("");
    setConflict(false);
    const { locationId, address, hours, photoAssetId } = settings.pickup;
    try {
      const result = await growthRequest<VersionedSettings>(settingsPath, {
        method: "PATCH",
        body: {
          expectedVersion: settings.version,
          acceptingOrders: settings.acceptingOrders,
          deliveryEnabled: settings.deliveryEnabled,
          pickupEnabled: settings.pickupEnabled,
          pickup: {
            locationId,
            address: address.trim(),
            hours: hours.trim(),
            photoAssetId,
          },
        },
      });
      if (DEMO) {
        const { version: _version, ...fulfillment } = result;
        setData((previous) => ({
          ...previous,
          config: {
            ...previous.config,
            fulfillment,
            serviceEnabled: canAcceptOrders(result),
          },
        }));
      }
      setSaved(result);
      setDraft(null);
      setConfirm(false);
      void resource.reload();
      void queryClient.invalidateQueries({ queryKey: ["public-config"] });
      toast("领取方式已保存");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存失败，请重试。");
      setConflict(
        cause instanceof ApiError && cause.code === "VERSION_CONFLICT",
      );
      setConfirm(false);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="fulfillment-settings">
      <PageHeading
        title="领取方式"
        description="设置客户下单时可用的领取方式。"
      />
      {!settings && resource.loading && (
        <Panel>
          <ResourceSkeleton variant="detail" />
        </Panel>
      )}
      {!settings && resource.error && (
        <Panel>
          <ErrorState message={resource.error} retry={resource.reload} />
        </Panel>
      )}
      {settings && (
        <RefreshStatus
          loading={resource.refreshing}
          error={resource.error || undefined}
          retry={resource.reload}
        />
      )}
      {settings && (
        <Panel>
          <SettingsSwitch
            label="开放接单"
            checked={settings.acceptingOrders}
            disabled={saving}
            detail={
              !settings.acceptingOrders
                ? "管理员已手动暂停接单"
                : accepting
                  ? "配送和自取至少有一种可用时接单"
                  : "当前没有可用的领取方式"
            }
            action={
              <span
                className={`badge ${accepting ? "green" : "gray"}`}
                role="status"
              >
                {accepting ? "接单中" : "已暂停"}
              </span>
            }
            onChange={() =>
              patch({ acceptingOrders: !settings.acceptingOrders })
            }
          />
          <SettingsSwitch
            label="配送"
            detail="客户选择楼栋和预约时段"
            checked={settings.deliveryEnabled}
            disabled={saving}
            action={
              adminNavAllowed(`${ADMIN}/map`, staff?.capabilities ?? []) && (
                <Link className="btn secondary" to={`${ADMIN}/map`}>
                  校园地图
                </Link>
              )
            }
            onChange={() =>
              patch({ deliveryEnabled: !settings.deliveryEnabled })
            }
          />
          <SettingsSwitch
            label="自取"
            checked={settings.pickupEnabled}
            disabled={saving}
            detail={
              settings.pickupEnabled && !settings.pickup.address.trim()
                ? "待配置 · 添加详细地址后可用"
                : "装袋完成后通知客户到指定地点领取"
            }
            onChange={() => patch({ pickupEnabled: !settings.pickupEnabled })}
          />
          {settings.pickupEnabled && (
            <PickupFields
              pickup={settings.pickup}
              disabled={saving}
              onChange={patchPickup}
              onUploadBusy={setUploading}
            />
          )}
          {error && (
            <Notice type="error" reveal>
              {error}
              {conflict && (
                <div className="button-row">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setSaved(null);
                      setDraft(null);
                      setError("");
                      setConflict(false);
                      void resource.reload();
                    }}
                  >
                    放弃修改并重新加载
                  </Button>
                </div>
              )}
            </Notice>
          )}
          <div className="button-row fulfillment-settings-save">
            <Button
              busy={saving && !confirm}
              disabled={uploading}
              onClick={() => (accepting ? void save() : setConfirm(true))}
            >
              <Save size={16} aria-hidden="true" /> 保存设置
            </Button>
          </div>
        </Panel>
      )}
      {confirm && (
        <Modal
          title="确认暂停接单"
          onClose={() => {
            if (!saving) setConfirm(false);
          }}
        >
          <p>保存后将暂停接收新订单，已有订单继续履约。</p>
          <div className="button-row">
            <Button
              variant="secondary"
              disabled={saving}
              onClick={() => setConfirm(false)}
            >
              返回修改
            </Button>
            <Button busy={saving} onClick={() => void save()}>
              保存并暂停接单
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
