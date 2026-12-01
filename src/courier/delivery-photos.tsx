import { useEffect, useRef, useState } from "react";
import { Camera, Image as ImageIcon, RotateCcw, X } from "lucide-react";
import { Button, Notice } from "../components/ui";
import { DEMO, request } from "../lib/api";
import { isV1ImageUpload } from "../v1/upload-client";
import { loadPhotoDraft, savePhotoDraft, type DraftPhoto } from "./delivery-photo-cache";
import { photoTransfer, submissionErrorText } from "./task-state";
import "./delivery-photos.css";

const maxPhotos = 5;
type PhotoDraft = { scope: string | null; photos: DraftPhoto[]; loaded: boolean };

export function useDeliveryPhotos(scope: string | null, assignmentId: string) {
  const [draft, setDraft] = useState<PhotoDraft>({ scope: null, photos: [], loaded: false });
  const latest = useRef(draft);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const running = useRef(new Map<string, AbortController>());
  const [transfers, setTransfers] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [cacheWarning, setCacheWarning] = useState(false);

  useEffect(() => {
    let active = true;
    currentScope.current = scope;
    const initial = { scope, photos: [], loaded: !scope };
    latest.current = initial;
    setDraft(initial);
    setTransfers({});
    setError("");
    setCacheWarning(false);
    if (scope) {
      void loadPhotoDraft(scope).catch(() => [] as DraftPhoto[]).then((photos) => {
        if (!active) return;
        const restored = { scope, photos, loaded: true };
        latest.current = restored;
        setDraft(restored);
      });
    }
    return () => {
      active = false;
      if (currentScope.current === scope) currentScope.current = null;
      for (const controller of running.current.values()) controller.abort();
      running.current.clear();
    };
  }, [scope]);

  const save = async (photos: DraftPhoto[], added: DraftPhoto[] = []) => {
    if (!scope || currentScope.current !== scope || latest.current.scope !== scope) return;
    const next = { scope, photos, loaded: true };
    latest.current = next;
    setDraft(next);
    try {
      await savePhotoDraft(scope, photos, added);
    } catch {
      if (currentScope.current === scope) setCacheWarning(true);
    }
  };

  const replace = (photo: DraftPhoto) =>
    save(latest.current.photos.map((entry) => entry.id === photo.id ? photo : entry));

  const upload = async (photo: DraftPhoto) => {
    if (!scope || !assignmentId || currentScope.current !== scope || running.current.has(photo.id)) return;
    const controller = new AbortController();
    running.current.set(photo.id, controller);
    const active = () => !controller.signal.aborted && currentScope.current === scope;
    const entry = {
      ...photo,
      assignmentId,
      uploadKey: photo.assignmentId === assignmentId ? photo.uploadKey : crypto.randomUUID(),
      assetId: undefined,
      url: undefined,
      error: undefined,
    };
    const progress = (label: string) => {
      if (active()) setTransfers((current) => ({ ...current, [photo.id]: label }));
    };
    progress("正在上传照片…");
    try {
      await replace(entry);
      if (!active()) return;
      if (DEMO) {
        await replace({ ...entry, assetId: entry.id });
        return;
      }
      const form = new FormData();
      form.append("file", entry.file);
      form.append("purpose", "DELIVERY_PROOF");
      form.append("deliveryAssignmentId", assignmentId);
      const asset = await request<{ assetId: string; url?: string }>("/assets", {
        method: "POST",
        body: form,
        key: entry.uploadKey,
        signal: controller.signal,
        onUploadProgress: ({ loaded, total }) => progress(photoTransfer(loaded, total).label),
        onUploadComplete: () => progress("照片已传输，等待服务端确认…"),
      });
      if (!asset.assetId) throw new Error("未收到照片上传结果");
      if (active()) await replace({ ...entry, assetId: asset.assetId, url: asset.url });
    } catch (cause) {
      if (active()) await replace({ ...entry, error: submissionErrorText(cause) });
    } finally {
      if (running.current.get(photo.id) === controller) {
        running.current.delete(photo.id);
        if (active()) setTransfers(({ [photo.id]: _, ...current }) => current);
      }
    }
  };

  const add = async (files: File[]) => {
    if (!scope || !assignmentId || !latest.current.loaded || currentScope.current !== scope) return;
    const images = files.filter(isV1ImageUpload);
    const remaining = maxPhotos - latest.current.photos.length;
    const added = images.slice(0, remaining).map((file): DraftPhoto => ({
      id: crypto.randomUUID(),
      uploadKey: crypto.randomUUID(),
      assignmentId,
      file,
    }));
    setError(images.length > remaining
      ? "每次交付最多 5 张照片"
      : images.length < files.length ? "请选择图片格式的交付照片" : "");
    if (!added.length) return;
    setTransfers((current) => ({
      ...current,
      ...Object.fromEntries(added.map(({ id }) => [id, "等待上传…"])),
    }));
    await save([...latest.current.photos, ...added], added);
    for (const photo of added) {
      if (currentScope.current !== scope) return;
      if (latest.current.photos.some(({ id }) => id === photo.id)) await upload(photo);
    }
  };

  const remove = (id: string) => {
    running.current.get(id)?.abort();
    running.current.delete(id);
    setTransfers(({ [id]: _, ...current }) => current);
    setError("");
    void save(latest.current.photos.filter((photo) => photo.id !== id));
  };

  const clear = () => {
    if (!scope) return;
    if (currentScope.current === scope) {
      for (const controller of running.current.values()) controller.abort();
      running.current.clear();
      setTransfers({});
      setError("");
      void save([]);
    } else {
      void savePhotoDraft(scope, []).catch(() => {});
    }
  };

  const photos = draft.scope === scope ? draft.photos : [];
  const loaded = draft.scope === scope && draft.loaded;
  const ready = photos.flatMap((photo) =>
    photo.assetId && photo.assignmentId === assignmentId
      ? [{ ...photo, assetId: photo.assetId }] : [],
  );
  return {
    photos, ready, loaded, transfers, error, cacheWarning, add, upload, remove, clear,
    assignmentId,
    pending: !loaded || ready.length !== photos.length,
  };
}

function PhotoTile({
  photo,
  index,
  batch,
  error,
  transfer,
  disabled,
  onRemove,
  onRetry,
}: {
  photo: DraftPhoto;
  index: number;
  batch: boolean;
  error?: string;
  transfer?: string;
  disabled: boolean;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const [preview, setPreview] = useState("");
  const [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => {
    const url = URL.createObjectURL(photo.file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo.file]);

  const label = batch ? "批量交付照片预览" : "交付照片预览";
  return (
    <li className="delivery-photo-item">
      <div className="delivery-photo-tile" data-failed={!!error}>
        {preview && !previewFailed ? (
          <img src={preview} alt={index === 1 ? label : `${label} ${index}`}
            onError={() => setPreviewFailed(true)} />
        ) : (
          <ImageIcon size={24} role="img" aria-label={label} />
        )}
        {error && (
          <button type="button" className="delivery-photo-retry"
            disabled={disabled} aria-label={`重新上传第 ${index} 张照片`} onClick={onRetry}>
            <RotateCcw size={24} aria-hidden="true" />
          </button>
        )}
        <button type="button" className="delivery-photo-remove"
          disabled={disabled} aria-label={`移除第 ${index} 张照片`} onClick={onRemove}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      {!error && (
        <span className="delivery-photo-caption" role={transfer ? "status" : undefined}>
          {transfer || (photo.assetId ? "照片已就绪" : "等待上传")}
        </span>
      )}
    </li>
  );
}

export function DeliveryPhotoPicker({
  draft,
  batch = false,
  disabled = false,
  skip = false,
}: {
  draft: ReturnType<typeof useDeliveryPhotos>;
  batch?: boolean;
  disabled?: boolean;
  skip?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const locked = disabled || !draft.loaded || !draft.assignmentId || skip;
  const failures = draft.photos.map((photo) =>
    draft.transfers[photo.id] ? undefined :
      photo.assignmentId !== draft.assignmentId ? "配送执行已变更，请重新上传这张照片" :
        photo.error || (!photo.assetId ? "上传未完成，请重试" : undefined),
  );
  return (
    <div className="delivery-photo-picker">
      <input ref={input} className={batch ? "batch-proof-file" : "delivery-proof-file"}
        type="file" hidden accept="image/*" capture="environment" multiple
        disabled={locked || draft.photos.length >= maxPhotos}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = "";
          void draft.add(files);
        }} />
      <div className="delivery-photo-picker-heading">
        <Button type="button" variant="secondary"
          disabled={locked || draft.photos.length >= maxPhotos}
          onClick={() => input.current?.click()}>
          <Camera size={18} aria-hidden="true" />
          {draft.photos.length ? "添加照片" : "拍照或选择照片"}
        </Button>
        <span aria-label={`已选择 ${draft.photos.length} 张，最多 ${maxPhotos} 张`}>
          {draft.photos.length} / {maxPhotos} 张
        </span>
      </div>
      {draft.error && <Notice type="error" reveal>{draft.error}</Notice>}
      {draft.cacheWarning && draft.photos.length > 0 && (
        <Notice type="warning">设备未能保存照片草稿，请留在此页，联网后重试。</Notice>
      )}
      {failures.some(Boolean) && (
        <Notice type="error" reveal>
          <div role="alert">
            {failures.map((reason, index) => reason && (
              <p key={draft.photos[index].id}>第 {index + 1} 张照片：{reason}</p>
            ))}
          </div>
        </Notice>
      )}
      {draft.photos.length > 0 && (
        <ul className="delivery-photo-grid" role="list">
          {draft.photos.map((photo, index) => (
            <PhotoTile key={photo.id} photo={photo} index={index + 1} batch={batch}
              error={failures[index]} transfer={draft.transfers[photo.id]} disabled={locked}
              onRemove={() => draft.remove(photo.id)} onRetry={() => void draft.upload(photo)} />
          ))}
        </ul>
      )}
    </div>
  );
}
