import { SearchSuggestions } from "../components/search-suggestions";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Mail, LogOut, ShieldCheck, UserPlus } from "lucide-react";
import {
  Button,
  Field,
  Modal,
  Notice,
  PageHeading,
  Panel,
} from "../components/ui";
import { ADMIN, DEMO } from "../lib/api";
import { useStore } from "../lib/store";
import type { Staff } from "../lib/types";
import { growthRequest, useGrowthResource } from "../growth/client";
import { useIdentity } from "../growth/identity";
import {
  ConfirmAction,
  ResourceState,
  SubmitState,
  useSubmit,
} from "./growth/common";
import { localDate, mailStatus } from "./growth/logic";
import { canDispatch, staffRoleLabel } from "../lib/staff-roles";
import "./staff-account.css";
import { StaffPayrollPanel } from "../v1/payroll";
import {
  CAPABILITY_CATALOG,
  staffGrantableAccountsPath,
  staffGrantPayload,
  staffUpdatePayload,
  type StaffGrantableAccount,
} from "../v1/admin-api";
import "./growth.css";

/** A conservative local guard; the server must enforce this against its full staff set. */
export function staffChangeBlocker(
  rows: Staff[],
  currentId: string,
  target: Staff,
  next: Pick<Staff, "enabled" | "role" | "status" | "capabilities">,
): string {
  const losesAdmin =
    !next.enabled ||
    next.role !== "ADMIN" ||
    next.status === "DISABLED" ||
    next.status === "PENDING_SETUP" ||
    (next.capabilities !== undefined && !next.capabilities.includes("*"));
  if (
    target.id === currentId &&
    (!next.enabled ||
      next.role !== target.role ||
      next.status === "DISABLED" ||
      next.status === "PENDING_SETUP")
  )
    return "不能停用自己的账号或修改自己的角色，请由其他有权限的管理员操作。";
  const full = (row: Staff) =>
    row.role === "ADMIN" &&
    row.enabled &&
    row.status !== "DISABLED" &&
    !row.mustChangePassword &&
    row.status !== "PENDING_SETUP" &&
    row.capabilities?.includes("*");
  if (full(target) && losesAdmin && rows.filter(full).length <= 1)
    return "不能停用或降级最后一个活跃的完整权限管理员。";
  return "";
}
export function StaffAccountPage({ courier = false }: { courier?: boolean }) {
  const identity = useIdentity();
  const { staff, customer } = identity;
  const submit = useSubmit();
  const navigate = useNavigate();
  const login = courier ? "/courier/login" : ADMIN + "/login";
  if (!identity.staffReady) return <Notice>正在读取员工身份…</Notice>;
  if (!staff)
    return (
      <Link className="btn secondary" to={login}>
        登录工作台
      </Link>
    );
  return (
    <div className="admin-growth">
      <PageHeading title="个人账号" />
      <SubmitState state={submit} />
      <Panel className="staff-profile">
        <dl className="growth-facts">
          <div>
            <dt>姓名</dt>
            <dd>{staff.name}</dd>
          </div>
          <div>
            <dt>角色</dt>
            <dd>{staffRoleLabel(staff)}</dd>
          </div>
          <div>
            <dt>邮箱</dt>
            <dd>
              {customer.account?.emailMasked || staff.emailMasked || "未设置"}
            </dd>
          </div>
        </dl>
        <div className="staff-actions">
          <Link to="/u/account" className="btn secondary">
            邮箱与密码
          </Link>
          <Link to="/u/account/security" className="btn secondary">
            登录设备
          </Link>
          <Button
            variant="text"
            busy={submit.pending}
            disabled={!submit.online}
            onClick={async () => {
              const result = await submit.run(identity.logoutCustomer);
              if (result.ok) navigate(login, { replace: true });
            }}
          >
            退出登录
          </Button>
        </div>
      </Panel>
      {!staff.mustChangePassword && <StaffPayrollPanel />}
    </div>
  );
}

type StaffDraft = {
  target: Staff | StaffGrantableAccount;
  name: string;
  phone: string;
  admin: boolean;
  courier: boolean;
  capabilities: string[];
  status: NonNullable<Staff["status"]>;
  discountLevel: string;
};

function isEmployee(target: StaffDraft["target"]): target is Staff {
  return "role" in target;
}

function accountLabel(target: StaffDraft["target"]) {
  if (!isEmployee(target)) return target.emailMasked;
  return target.accountEmail || target.emailMasked || "未绑定邮箱";
}

function draftFrom(target: StaffDraft["target"]): StaffDraft {
  if (!isEmployee(target))
    return {
      target,
      name: target.displayName || "",
      phone: "",
      admin: false,
      courier: false,
      capabilities: [],
      status: "ACTIVE",
      discountLevel: "",
    };
  const caps = target.isSuperAdmin ? ["*"] : (target.capabilities ?? []);
  return {
    target,
    name: target.name,
    phone: target.phone || "",
    admin: target.role === "ADMIN",
    courier: target.role === "COURIER" || caps.includes("courier.execute"),
    capabilities: caps.filter((key) => key !== "courier.execute"),
    status: target.status ?? (target.enabled ? "ACTIVE" : "DISABLED"),
    discountLevel: String(target.discountLevel ?? ""),
  };
}

function selectedRoles(draft: StaffDraft) {
  const role: Staff["role"] = draft.admin ? "ADMIN" : "COURIER";
  const caps = draft.capabilities.includes("*") ? ["*"] : draft.capabilities;
  return {
    role,
    capabilities: !draft.admin
      ? []
      : draft.courier && !caps.includes("*")
        ? [...caps, "courier.execute"]
        : caps,
  };
}

function StaffFields({
  draft,
  change,
  locked,
  owned,
}: {
  draft: StaffDraft;
  change: (next: StaffDraft) => void;
  locked: boolean;
  owned: string[];
}) {
  const { target, capabilities } = draft;
  const employee = isEmployee(target);
  const superAdmin = employee && target.isSuperAdmin;
  const full = capabilities.includes("*");
  const dispatch = draft.admin && canDispatch(capabilities);
  function toggleCapability(key: string, checked: boolean) {
    change({
      ...draft,
      capabilities: checked
        ? [...capabilities, key]
        : capabilities.filter((item) => item !== key),
    });
  }
  return (
    <>
      <div className="staff-email">
        <span>客户账号</span>
        <strong>{accountLabel(target)}</strong>
      </div>
      <div className="staff-fields">
        <Field label="姓名">
          <input
            value={draft.name}
            maxLength={120}
            required={employee}
            placeholder={employee ? undefined : "默认使用客户昵称"}
            onChange={(e) => change({ ...draft, name: e.target.value })}
          />
        </Field>
        <Field label="手机号">
          <input
            type="tel"
            value={draft.phone}
            maxLength={32}
            placeholder="选填"
            onChange={(e) => change({ ...draft, phone: e.target.value })}
          />
        </Field>
        <Field label="员工折扣">
          <select
            disabled={locked}
            value={draft.discountLevel}
            onChange={(e) =>
              change({ ...draft, discountLevel: e.target.value })
            }
          >
            <option value="">不设置</option>
            {[1, 2, 3, 4, 5, 6].map((level) => (
              <option key={level} value={level}>
                等级 {level}
              </option>
            ))}
          </select>
        </Field>
        {employee && (
          <Field label="员工状态">
            <select
              disabled={locked}
              value={draft.status}
              onChange={(e) =>
                change({
                  ...draft,
                  status: e.target.value as StaffDraft["status"],
                })
              }
            >
              <option value="ACTIVE">已启用</option>
              {target.status === "PENDING_SETUP" && (
                <option value="PENDING_SETUP">待设置</option>
              )}
              <option value="DISABLED">已停用</option>
            </select>
          </Field>
        )}
      </div>
      <fieldset className="staff-options">
        <legend>角色{locked && <small>只读</small>}</legend>
        <div className="staff-choices">
          <label>
            <input
              type="checkbox"
              checked={draft.admin}
              disabled={locked}
              onChange={(e) =>
                change({
                  ...draft,
                  admin: e.target.checked,
                  courier: draft.courier || dispatch,
                })
              }
            />
            {superAdmin ? "超级管理员" : "管理员"}
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.courier || dispatch}
              disabled={locked || dispatch}
              onChange={(e) => change({ ...draft, courier: e.target.checked })}
            />
            配送员
          </label>
        </div>
        {!draft.admin && !draft.courier && (
          <small role="alert">请至少选择一个角色</small>
        )}
        {!locked && dispatch && (
          <small>{full ? "全部管理权限" : "配送调度"}已包含配送员权限</small>
        )}
      </fieldset>
      {draft.admin && (
        <fieldset className="staff-options">
          <legend>管理权限{locked && <small>只读</small>}</legend>
          <div className="staff-choices">
            {CAPABILITY_CATALOG.filter((item) => item.enforced).map(
              ({ key, label, description }) => (
                <label key={key} title={description}>
                  <input
                    type="checkbox"
                    checked={full || capabilities.includes(key)}
                    disabled={
                      locked ||
                      (full && key !== "*") ||
                      (!owned.includes("*") && !owned.includes(key))
                    }
                    onChange={(e) => toggleCapability(key, e.target.checked)}
                  />
                  {key === "*" ? "全部管理权限" : label}
                </label>
              ),
            )}
          </div>
        </fieldset>
      )}
    </>
  );
}

export function StaffManagementPage() {
  const identity = useIdentity(),
    store = useStore(),
    submit = useSubmit();
  const { staff } = identity,
    rows = store.data.staff;
  const owned = staff?.capabilities ?? [];
  const allowed =
    staff?.role === "ADMIN" &&
    !staff.mustChangePassword &&
    (owned.includes("*") || owned.includes("staff.manage"));
  const disabled = !allowed || submit.pending || !submit.online;
  const [action, setAction] = useState<{
    row: Staff;
    kind: "send-setup" | "revoke-sessions";
  } | null>(null);
  const [draft, setDraft] = useState<StaffDraft | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const [term, setTerm] = useState("");
  useEffect(() => {
    if (search === null) return;
    const timer = window.setTimeout(() => setTerm(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  const grantable = useGrowthResource<{ items: StaffGrantableAccount[] }>(
    search !== null && term === search.trim() && !DEMO && term.length >= 3
      ? staffGrantableAccountsPath(term)
      : null,
  );
  useEffect(() => {
    setDraft(null);
    setConfirm(false);
    setSearch(null);
    setTerm("");
    setAction(null);
  }, [identity.generation]);
  const employee = draft && isEmployee(draft.target) ? draft.target : null;
  const self = employee?.id === staff?.id;
  const locked = !!employee && (self || !!employee.isSuperAdmin);
  const canEdit = (row: Staff) =>
    row.version !== undefined &&
    (!row.allowedActions || row.allowedActions.includes("edit")) &&
    (!row.isSuperAdmin || row.id === staff?.id);
  const viewOnly = !!employee && !canEdit(employee);
  const unchangedProfile =
    self &&
    employee &&
    draft &&
    draft.name.trim() === employee.name &&
    draft.phone.trim() === employee.phone;
  const onSave = async (reason: string) => {
    if (
      !draft ||
      !staff ||
      disabled ||
      viewOnly ||
      unchangedProfile ||
      (!draft.admin && !draft.courier)
    )
      return false;
    const result = await submit.run(
      async () => {
        const details = {
          name: draft.name,
          phone: draft.phone,
          ...selectedRoles(draft),
          discountLevel: draft.discountLevel
            ? Number(draft.discountLevel)
            : null,
          reason,
        };
        if (isEmployee(draft.target)) {
          const target = draft.target;
          const current = rows.find((row) => row.id === target.id);
          if (
            !current ||
            !canEdit(current) ||
            target.version === undefined ||
            current.version !== target.version
          )
            throw new Error("员工资料已变化，请重新打开后编辑。");
          const enabled = draft.status !== "DISABLED";
          const blocker = staffChangeBlocker(rows, staff.id, target, {
            enabled,
            role: details.role,
            capabilities: details.capabilities,
            status: draft.status,
          });
          if (blocker) throw new Error(blocker);
          const body = staffUpdatePayload({
            ...details,
            actorId: staff.id,
            target: { ...target, version: target.version },
            enabled,
            status: draft.status,
          });
          const path = "/admin/staff/" + encodeURIComponent(target.id);
          if (DEMO) {
            const saved = await store.act(
              path,
              body,
              (data) => ({
                ...data,
                staff: data.staff.map((row) =>
                  row.id === target.id
                    ? { ...row, ...body, version: target.version! + 1 }
                    : row,
                ),
              }),
              "PATCH",
            );
            if (!saved) throw new Error("员工资料保存失败");
          } else await growthRequest(path, { method: "PATCH", body });
        } else {
          if (DEMO) throw new Error("演示模式无法授予员工权限");
          await growthRequest("/admin/staff", {
            method: "POST",
            body: staffGrantPayload({ ...details, account: draft.target }),
          });
        }
      },
      employee ? "已保存员工资料" : "已授予员工权限",
    );
    if (result.ok) {
      setDraft(null);
      setConfirm(false);
      if (self) await identity.refreshStaff();
      await store.refresh();
    }
    return result.ok;
  };
  const actionIcons = { "send-setup": Mail, "revoke-sessions": LogOut };
  const names = {
    "send-setup": "发送密码重置邮件",
    "revoke-sessions": "退出所有设备",
  };
  return (
    <div className="admin-growth">
      <PageHeading
        title="员工账号管理"
        action={
          <Button
            disabled={disabled}
            onClick={() => {
              submit.setError("");
              setTerm("");
              setSearch("");
            }}
          >
            <UserPlus size={16} />
            授予员工权限
          </Button>
        }
      />
      {!allowed && <Notice type="warning">当前账号没有员工管理权限</Notice>}
      {!draft && !action && <SubmitState state={submit} />}
      <ResourceState
        loading={store.loading}
        error={store.error}
        reload={store.refresh}
        empty={!store.loading && !store.error && !rows.length}
      />
      {allowed && rows.length > 0 && (
        <Panel className="staff-directory">
          {rows.map((row) => (
            <article className="staff-row" key={row.id}>
              <div className="staff-person">
                <strong>
                  {row.name}
                  {row.id === staff?.id && <small>我</small>}
                </strong>
                <span>{accountLabel(row)}</span>
              </div>
              <div className="staff-summary">
                <strong>{staffRoleLabel(row)}</strong>
                <span>
                  {row.status === "PENDING_SETUP"
                    ? "待设置"
                    : row.enabled
                      ? "已启用"
                      : "已停用"}
                  {row.discountLevel ? " · 折扣等级 " + row.discountLevel : ""}
                </span>
                {row.lastLoginAt && (
                  <small>最近登录 {localDate(row.lastLoginAt)}</small>
                )}
              </div>
              <div className="staff-actions">
                <Button
                  variant="secondary"
                  disabled={disabled}
                  aria-label={
                    (canEdit(row) ? "编辑" : "查看") + "员工权限：" + row.name
                  }
                  onClick={() => {
                    submit.setError("");
                    setDraft(draftFrom(row));
                  }}
                >
                  <ShieldCheck size={17} />
                  {canEdit(row) ? "编辑权限" : "查看权限"}
                </Button>
                {canEdit(row) &&
                  (Object.keys(names) as (keyof typeof names)[]).map((kind) => {
                    const Icon = actionIcons[kind];
                    if (
                      row.allowedActions &&
                      !row.allowedActions.includes(kind)
                    )
                      return null;
                    return (
                      <button
                        type="button"
                        key={kind}
                        title={names[kind]}
                        className="icon-btn"
                        aria-label={names[kind] + "：" + row.name}
                        disabled={disabled}
                        onClick={() => {
                          submit.setError("");
                          setAction({ kind, row });
                        }}
                      >
                        <Icon size={18} />
                      </button>
                    );
                  })}
              </div>
            </article>
          ))}
        </Panel>
      )}
      {search !== null && (
        <Modal
          title="授予员工权限"
          onClose={() => setSearch(null)}
          className="staff-dialog"
        >
          {DEMO ? (
            <Notice>演示模式无法检索客户账号</Notice>
          ) : (
            <SearchSuggestions
              label="搜索客户账号"
              autoFocus
              placeholder="输入邮箱或姓名，至少 3 个字符"
              value={search}
              onValueChange={setSearch}
              minimum={3}
              inline
              pending={term !== search.trim() || grantable.loading}
              status={
                term.length >= 3
                  ? grantable.error || "没有可授权的账号"
                  : undefined
              }
              options={(grantable.data?.items ?? []).map((account) => ({
                key: account.id,
                value: account.displayName || account.emailMasked,
                detail: account.displayName ? account.emailMasked : undefined,
                keywords: term,
              }))}
              onPick={(option) => {
                const account = grantable.data?.items.find(
                  (item) => item.id === option.key,
                );
                if (account) {
                  setDraft(draftFrom(account));
                  setSearch(null);
                }
              }}
            />
          )}
        </Modal>
      )}
      {draft && !confirm && (
        <Modal
          title={
            viewOnly
              ? "查看员工权限"
              : employee
                ? "编辑员工权限"
                : "授予员工权限"
          }
          className="staff-dialog"
          onClose={() => {
            setDraft(null);
            submit.setError("");
          }}
        >
          <form
            className="growth-stack staff-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (disabled || viewOnly || (!draft.admin && !draft.courier))
                return;
              submit.setError("");
              setConfirm(true);
            }}
          >
            <SubmitState state={submit} />
            <fieldset disabled={viewOnly} className="staff-body">
              <StaffFields
                draft={draft}
                change={setDraft}
                locked={locked || viewOnly}
                owned={owned}
              />
            </fieldset>
            {!viewOnly && (
              <div className="staff-footer">
                {!employee && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setDraft(null);
                      setSearch(term);
                    }}
                  >
                    重新选择
                  </Button>
                )}
                <Button
                  type="submit"
                  disabled={
                    disabled ||
                    (!draft.admin && !draft.courier) ||
                    !!unchangedProfile ||
                    (!!employee && !draft.name.trim())
                  }
                >
                  {employee ? "保存更改" : "授予权限"}
                </Button>
              </div>
            )}
          </form>
        </Modal>
      )}
      {draft && confirm && (
        <ConfirmAction
          title={employee ? "确认保存" : "确认授予员工权限"}
          pending={submit.pending}
          error={submit.error}
          onClose={() => setConfirm(false)}
          onConfirm={onSave}
          contentAsNotice={false}
        >
          <div className="staff-confirm">
            <strong>{draft.name || accountLabel(draft.target)}</strong>
            {draft.name && <span>{accountLabel(draft.target)}</span>}
            <span>
              {staffRoleLabel({
                ...selectedRoles(draft),
                isSuperAdmin: employee?.isSuperAdmin,
              })}
              {!locked &&
                draft.admin &&
                draft.capabilities.includes("*") &&
                " · 全部管理权限"}
              {draft.status === "DISABLED" ? " · 停用员工权限" : ""}
            </span>
          </div>
        </ConfirmAction>
      )}
      {action && (
        <ConfirmAction
          title={names[action.kind]}
          pending={submit.pending}
          error={submit.error}
          onClose={() => setAction(null)}
          onConfirm={async (reason) => {
            if (!allowed) return false;
            const result = await submit.run(() =>
              growthRequest<{
                status?: string;
                message?: string;
              }>(
                `/admin/staff/${encodeURIComponent(action.row.id)}/${action.kind}`,
                {
                  method: "POST",
                  body: {
                    reason,
                    ...(action.row.version !== undefined
                      ? { expectedVersion: action.row.version }
                      : {}),
                  },
                },
              ),
            );
            if (!result.ok) return false;
            if (action.kind === "send-setup") {
              store.toast(
                `${mailStatus(result.data.status)}${result.data.message ? ` · ${result.data.message}` : ""}`,
              );
            } else store.toast("员工会话撤销请求已完成");
            await store.refresh();
            if (
              action.kind === "revoke-sessions" &&
              action.row.id === staff?.id
            ) {
              identity.clearCustomer();
            }
            return true;
          }}
        >
          {action.kind === "send-setup"
            ? "将向绑定邮箱发送密码重置邮件。"
            : "该账号的所有设备都需要重新登录。"}
          <p>
            {action.row.name}（{accountLabel(action.row)}）
          </p>
        </ConfirmAction>
      )}
    </div>
  );
}
