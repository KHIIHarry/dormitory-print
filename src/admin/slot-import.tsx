import { useState } from "react";
import { Download, FileSpreadsheet } from "lucide-react";
import { SlotCardDetails } from "../components/delivery-slot-card";
import { FileDropzone } from "../components/file-dropzone";
import { Button, Modal, Notice } from "../components/ui";
import { ApiError, mutation, request } from "../lib/api";
import type { components } from "../lib/api-schema";
import { formatDisplayTime } from "../lib/display-format";
import "./slot-import.css";

const importPath = "/admin/slots/import";
const apiBase = (import.meta.env.VITE_API_BASE_URL || "/api/v1").replace(
  /\/$/,
  "",
);
const workbookMime =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const maxFileBytes = 2 * 1024 * 1024;
const weekdayFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  weekday: "short",
});

type ImportRow = components["schemas"]["SlotImportRowPreview"];
type ImportIssue = components["schemas"]["SlotImportIssue"];
type ImportPreview = components["schemas"]["SlotImportPreview"];
type ImportResult = components["schemas"]["SlotImportResult"];

function importIssues(details: unknown): ImportIssue[] {
  if (
    !details ||
    typeof details !== "object" ||
    !("rows" in details) ||
    !Array.isArray(details.rows)
  )
    return [];
  return details.rows.filter(
    (issue) =>
      Number.isInteger(issue?.row) && typeof issue?.message === "string",
  );
}

export function SlotImportButton({
  onImported,
}: {
  onImported: (count: number) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <FileSpreadsheet size={17} aria-hidden="true" />
        Excel 导入
      </Button>
      {open && (
        <SlotImportDialog
          onClose={() => setOpen(false)}
          onImported={(count) => {
            setOpen(false);
            onImported(count);
          }}
        />
      )}
    </>
  );
}

function SlotImportDialog({
  onClose,
  onImported,
}: {
  onClose: () => void;
  onImported: (count: number) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"preview" | "commit" | null>(null);
  const issues = preview?.errors ?? [];
  const planId = preview?.rows.length && !issues.length ? preview.planId : null;

  const selectFile = (files: FileList) => {
    const selected = files[0];
    const message =
      files.length !== 1
        ? "每次请选择一个 .xlsx 文件"
        : !/\.xlsx$/i.test(selected.name)
          ? "请选择 .xlsx 文件"
          : selected.size > maxFileBytes
            ? "文件不能超过 2 MB"
            : selected.size === 0
              ? "所选文件为空，请重新选择"
              : "";
    setFile(message ? null : selected);
    setFileError(message);
    setError("");
    setPreview(null);
  };

  const analyze = async () => {
    if (!file || busy) return;
    const body = new FormData();
    body.append("file", file);
    setBusy("preview");
    setError("");
    setPreview(null);
    try {
      const result = await request<ImportPreview>(`${importPath}/preview`, {
        method: "POST",
        body,
      });
      if (result.errors.length || result.rows.length) setPreview(result);
      else setError("文件中没有可导入的配送时段，请检查模板填写内容");
    } catch (cause) {
      setError(
        cause instanceof ApiError ? cause.message : "无法预览文件，请重试",
      );
    } finally {
      setBusy(null);
    }
  };

  const commit = async () => {
    if (!planId || busy) return;
    setBusy("commit");
    setError("");
    try {
      const result = await mutation<ImportResult>(`${importPath}/commit`, {
        planId,
      });
      onImported(result.createdCount);
    } catch (cause) {
      setError(
        cause instanceof ApiError
          ? cause.message
          : "暂时无法确认导入结果，请重试",
      );
      if (cause instanceof ApiError && cause.status === 409) {
        setPreview({
          planId: null,
          rows: [],
          errors: importIssues(cause.details),
        });
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="Excel 导入配送时段" onClose={() => !busy && onClose()} wide>
      <div className="slot-import-form">
        <div className="slot-import-intro">
          <p>下载并填写模板，核对预览后批量新增配送时段。</p>
          <a
            className="btn secondary"
            href={`${apiBase}${importPath}/template`}
          >
            <Download size={16} aria-hidden="true" />
            下载 Excel 模板
          </a>
        </div>
        <div className="field">
          <span>Excel 文件</span>
          <FileDropzone
            label="Excel 文件"
            accept={`.xlsx,${workbookMime}`}
            icon={<FileSpreadsheet size={20} />}
            title={file?.name || "选择 Excel 文件"}
            hint={file ? "点击或拖放以更换" : "点击选择或拖放文件"}
            disabled={!!busy}
            onFiles={selectFile}
          />
          <small>支持 .xlsx，最多 200 个时段，文件不超过 2 MB。</small>
          {fileError && (
            <small className="field-error" role="alert">
              {fileError}
            </small>
          )}
        </div>
        {planId && preview && <SlotImportPreview rows={preview.rows} />}
        {(error || issues.length > 0) && (
          <Notice type="error" role="alert" reveal>
            {issues.length ? (
              <>
                <strong>{error || "请修正以下内容后重新上传"}</strong>
                <ul
                  className="slot-import-errors"
                  tabIndex={0}
                  aria-label="导入校验错误"
                >
                  {issues.map(({ row, message }, index) => (
                    <li key={index}>
                      {row > 0 && `第 ${row} 行 · `}
                      {message}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              error
            )}
          </Notice>
        )}
        <div className="button-row slot-import-actions">
          <Button
            variant="secondary"
            disabled={!file || !!busy}
            busy={busy === "preview"}
            busyLabel="正在校验"
            onClick={() => void analyze()}
          >
            预览导入
          </Button>
          {planId && preview && (
            <Button
              disabled={!!busy}
              busy={busy === "commit"}
              busyLabel="正在导入"
              onClick={() => void commit()}
            >
              确认导入 {preview.rows.length} 个时段
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}

function SlotImportPreview({ rows }: { rows: ImportRow[] }) {
  return (
    <section className="slot-import-preview" aria-label="配送时段预览">
      <p role="status">
        <strong>{rows.length} 个待导入时段</strong> · 北京时间
      </p>
      <ul className="slot-choices" tabIndex={0} aria-label="待导入时段">
        {rows.map((row) => (
          <li className="slot-preview-card" key={row.row}>
            <SlotCardDetails
              slot={{
                ...row,
                weekday: weekdayFormatter.format(
                  new Date(`${row.date}T00:00:00+08:00`),
                ),
              }}
            />
            <footer>
              <span>
                {row.campusName} · 第 {row.row} 行
              </span>
              <span>开放 {formatDisplayTime(row.openAt)}</span>
              <span>
                {row.capacity} 单 ·{" "}
                {row.autoPublish ? "截单后自动发布" : "手动发布"}
              </span>
              <span className="slot-preview-state" data-enabled={row.enabled}>
                {row.enabled ? "启用" : "停用"}
              </span>
            </footer>
          </li>
        ))}
      </ul>
    </section>
  );
}
