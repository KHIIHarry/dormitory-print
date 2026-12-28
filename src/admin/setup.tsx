import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
} from "react";
import {
  Link,
  Navigate,
  useNavigate,
  useLocation,
  useParams,
} from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  Check,
  CircleCheck,
  ClipboardCheck,
  KeyRound,
  LogOut,
  MapPin,
  Printer,
  RotateCw,
  TriangleAlert,
  CircleHelp,
} from "lucide-react";
import {
  Logo,
  Field,
  Button,
  Notice,
  Loading,
  ErrorState,
} from "../components/ui";
import { customerLoginPath } from "../components/role-switch";
import { useIdentity } from "../growth/identity";
import { useStore } from "../lib/store";
import {
  ADMIN,
  ApiError,
  DEMO,
  request,
  isUncertainSubmission,
} from "../lib/api";
import type { components } from "../lib/api-schema";
import { StepFields, useStepDraft } from "./setup-fields";
import "./setup.css";

type Schema = components["schemas"];
export type Setup = Schema["SetupView"];
const base = ADMIN + "/setup";
const login = customerLoginPath(ADMIN + "/");
const titles = {
  welcome: "欢迎使用 DormPrint",
  account: "创建超级管理员",
  contact: "营业信息",
  prices: "服务与价格",
  rules: "订单规则",
  pickup: "领取方式",
  mail: "邮件服务",
  review: "检查与完成",
};
export type Step = keyof typeof titles;
const steps = Object.keys(titles) as Step[];
const configSteps = steps.slice(2, -1);
function resume(saved: string[]) {
  return configSteps.find((step) => !saved.includes(step)) || "review";
}

function Frame({
  step,
  children,
  saved = [],
  signed = false,
  busy = false,
}: {
  step: Step;
  children: ReactNode;
  saved?: string[];
  signed?: boolean;
  busy?: boolean;
}) {
  const { logoutCustomer } = useIdentity();
  const nav = useNavigate();
  const heading = useRef<HTMLHeadingElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, [step]);
  const index = steps.indexOf(step);
  const percent = Math.round(((index + 1) * 100) / steps.length);
  return (
    <main className="setup-shell">
      <div className="setup-top">
        <Logo small />
        {signed && (
          <button
            className="text-link"
            disabled={busy}
            onClick={async () => {
              try {
                await logoutCustomer();
                nav("/u/", { replace: true });
              } catch {
                setError("退出失败，请检查网络后重试。");
              }
            }}
          >
            <LogOut size={16} />
            退出登录
          </button>
        )}
      </div>
      <div className="setup-layout">
        <aside aria-label="设置进度">
          <div className="setup-counter">
            营业设置{" "}
            <span>
              {index + 1} / {steps.length}
            </span>
          </div>
          <div className="setup-meter">
            <i style={{ width: percent + "%" }} />
          </div>
          <ol>
            {steps.map((s, i) => {
              const done =
                saved.includes(s) ||
                (signed && i < 2) ||
                (i === 0 && index > 0);
              return (
                <li
                  key={s}
                  aria-current={s === step ? "step" : undefined}
                  className={done ? "done" : ""}
                >
                  <span>{done ? <Check size={16} /> : i + 1}</span>
                  {s === "welcome" ? "欢迎" : titles[s]}
                  {s === "mail" && <small>可选</small>}
                </li>
              );
            })}
          </ol>
        </aside>
        <section className="setup-card">
          <h1 tabIndex={-1} ref={heading}>
            {titles[step]}
          </h1>
          {error && (
            <Notice type="error" reveal>
              {error}
            </Notice>
          )}
          {children}
        </section>
      </div>
    </main>
  );
}

function ClaimPage({ step }: { step: Step }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState(false);
  const status = useQuery({
    queryKey: ["claim", step],
    queryFn: () => request<Schema["ClaimStatus"]>("/setup"),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (status.isPending) return <Loading label="正在读取部署状态" />;
  if (status.isError)
    return (
      <ErrorState
        message={status.error.message}
        retry={() => void status.refetch()}
      />
    );
  if (created || !status.data.claimable)
    return (
      <Frame step="account">
        <Notice>
          {created
            ? "超级管理员已创建。请使用刚才的邮箱和密码登录，继续配置营业信息。"
            : "网页创建已关闭。若已通过网页或 CLI 创建账号，请使用核验过的邮箱和密码登录，继续配置营业信息。"}
        </Notice>
        <Link className="btn" to={login}>
          统一账号登录 <ArrowRight size={17} />
        </Link>
      </Frame>
    );
  if (step !== "welcome" && step !== "account")
    return <Navigate to={base} replace />;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const body = Object.fromEntries(new FormData(form));
    for (const input of form.querySelectorAll<HTMLInputElement>(
      "input[type=password]",
    ))
      input.value = "";
    setError("");
    setBusy(true);
    try {
      if (body.password !== body.confirmPassword)
        throw new Error("两次密码不一致，请重新输入密码和激活码。");
      await request("/setup/claim", { method: "POST", body });
      setCreated(true);
    } catch (e) {
      const err = e as ApiError;
      if (isUncertainSubmission(e) || err.code === "CLAIM_CLOSED") {
        const result = await status.refetch();
        if (!result.data?.claimable && !result.error) {
          return;
        }
      }
      setError(
        err.code === "VALIDATION_ERROR"
          ? "请检查邮箱格式及密码长度，密码首尾不能留空格。"
          : err.message,
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Frame step={step}>
      {step === "welcome" ? (
        <>
          <p>
            从第一份文件开始，设置你的宿舍打印服务。准备好这三样，就可以开始了。
          </p>
          <ul className="setup-materials">
            {(
              [
                [
                  KeyRound,
                  "部署终端与邮箱",
                  "取得一次性激活码，准备已核验的常用邮箱。",
                ],
                [
                  Printer,
                  "打印能力与单价",
                  "只提供黑白单面也可以，免费服务请填 0。",
                ],
                [
                  MapPin,
                  "联系方式与领取地点",
                  "仅开放自取时，准备详细地址即可。",
                ],
              ] as const
            ).map(([Icon, title, desc]) => (
              <li key={String(title)}>
                <span>
                  <Icon size={22} />
                </span>
                <div>
                  <b>{String(title)}</b>
                  <p>{String(desc)}</p>
                </div>
              </li>
            ))}
          </ul>
          <p>配置可分次完成。最后由你决定何时开始接单。</p>
          <div className="setup-actions">
            <Button onClick={() => nav(base + "/account")}>
              开始设置 <ArrowRight size={18} />
            </Button>
            <Link className="text-link" to={login}>
              已有账号，去登录
            </Link>
          </div>
        </>
      ) : (
        <>
          <p>
            仅部署负责人可创建。请使用已核验且由你控制的邮箱，之后用它登录。此步骤无需邮件服务。
          </p>
          <form onSubmit={submit} autoComplete="off" className="setup-stack">
            <Field
              label="一次性激活码"
              hint="在受控部署终端取码，15 分钟有效。过期或遗失请重新签发。"
            >
              <input
                type="password"
                autoComplete="off"
                name="code"
                required
                maxLength={128}
              />
            </Field>
            <Field label="工作用户名" hint="用于内部工作记录">
              <input
                name="username"
                required
                maxLength={120}
                pattern=".*\S.*"
                autoComplete="off"
              />
            </Field>
            <Field label="登录邮箱">
              <input
                type="email"
                required
                name="email"
                maxLength={254}
                autoComplete="off"
              />
            </Field>
            <div className="setup-pair">
              {["密码", "确认密码"].map((label, i) => (
                <Field key={label} label={label}>
                  <input
                    type="password"
                    name={i ? "confirmPassword" : "password"}
                    autoComplete="new-password"
                    placeholder="8 至 128 位"
                    minLength={8}
                    maxLength={128}
                    required
                  />
                </Field>
              ))}
            </div>
            {error && (
              <Notice type="error" reveal>
                {error}
              </Notice>
            )}
            <div className="setup-actions">
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => nav(base)}
              >
                上一步
              </Button>
              <Button busy={busy} type="submit">
                创建超级管理员
              </Button>
            </div>
            <Link className="text-link" to={login}>
              已通过 CLI 创建，去登录
            </Link>
          </form>
        </>
      )}
    </Frame>
  );
}

const labels = { PASS: "通过", BLOCK: "阻断", WARN: "警告", UNKNOWN: "未检测" };
function Results({ data }: { data: Setup }) {
  return (
    <>
      <p>
        接单开关{data.accepting ? "已开启" : "已关闭"} ·{" "}
        {data.ready ? "具备营业条件" : "仍有必填项待处理"}
      </p>
      <div className="setup-checks">
        {data.checks.map((check) => {
          const Icon =
            check.status === "PASS"
              ? CircleCheck
              : check.status === "UNKNOWN"
                ? CircleHelp
                : TriangleAlert;
          return (
            <div key={check.label} className={"setup-check " + check.status}>
              <span>
                <Icon size={16} />
                {labels[check.status]}
              </span>
              <div>
                <b>{check.label}</b>
                <p>{check.message}</p>
              </div>
              {configSteps.includes(check.step as Step) && (
                <Link
                  className="text-link"
                  to={base + "/" + check.step + "?review=1"}
                  aria-label={"去修改" + check.label}
                >
                  去修改
                </Link>
              )}
            </div>
          );
        })}
      </div>
      <p>
        检测于 {new Date(data.checkedAt).toLocaleString("zh-CN")}
        。运行环境异常请在部署终端执行 doctor 核验。
      </p>
    </>
  );
}

function Editor({ step, data }: { step: Step; data: Setup }) {
  const nav = useNavigate();
  const loc = useLocation();
  const backToReview = loc.search.includes("review=1");
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [failure, setFailure] = useState("");
  const [dirty, setDirty] = useState(false);
  const draft = useStepDraft(data);
  const { toast } = useStore();
  const locked = busy || uploading;
  const pending = useRef(false);
  const action = async (kind: "open" | "defer" | "step", editor?: string) => {
    if (locked || pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure("");
    try {
      const body = {
        expectedVersion: data.version,
        ...(kind === "step" ? draft.payload(step) : {}),
      };
      const result = await request<Schema["Progress"]>("/admin/setup/" + kind, {
        method: "POST",
        body,
      });
      if (kind !== "step") {
        toast(kind === "open" ? "已开启营业" : "已保留设置，暂不接单");
        nav(ADMIN + "/", { replace: true });
      } else {
        toast(step === "mail" ? "已记录邮件设置进度" : "已保存");
        const next = backToReview ? "review" : resume(result.saved);
        nav(
          editor
            ? ADMIN +
                "/" +
                editor +
                "?setup=" +
                (backToReview ? "review" : "pickup")
            : base + "/" + next,
        );
      }
    } catch (e) {
      const err = e as ApiError;
      setFailure(
        err.code === "VALIDATION_ERROR"
          ? "请检查输入范围和格式后重试。"
          : isUncertainSubmission(e)
            ? "提交结果待核实，联网后请重新读取。"
            : err.message,
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const review = step === "review";
  const reload = () => nav(loc.pathname + loc.search, { replace: true });
  const earlier = steps[steps.indexOf(step) - 1];
  return (
    <Frame step={step} signed saved={data.saved} busy={locked}>
      <div className="setup-state" role="status">
        {busy
          ? "正在保存…"
          : uploading
            ? "正在上传…"
            : failure
              ? "保存未确认"
              : review
                ? "已按当前配置检查"
                : dirty
                  ? "尚未保存"
                  : data.saved.includes(step)
                    ? "已保存"
                    : "待处理"}
      </div>
      {review ? (
        <Results data={data} />
      ) : (
        <div onChange={() => setDirty(true)}>
          <StepFields
            step={step}
            draft={draft}
            setUploading={setUploading}
            edit={(editor) => void action("step", editor)}
            disabled={locked}
          />
        </div>
      )}
      {failure && (
        <Notice type="error" reveal>
          {failure}{" "}
          <button className="text-link" onClick={reload}>
            重新读取
          </button>
        </Notice>
      )}
      <div className="setup-actions">
        {(step !== "contact" || backToReview) && (
          <Button
            variant="secondary"
            disabled={locked}
            onClick={() =>
              nav(base + "/" + (backToReview ? "review" : earlier))
            }
          >
            {backToReview ? "返回检查" : "上一步"}
          </Button>
        )}
        {review ? (
          <>
            <Button variant="secondary" disabled={locked} onClick={reload}>
              <RotateCw size={16} />
              重新检查
            </Button>
            {!data.accepting && (
              <Button
                busy={busy}
                disabled={!data.ready}
                onClick={() => void action("open")}
              >
                开启营业
              </Button>
            )}
          </>
        ) : (
          <Button
            busy={busy}
            disabled={uploading}
            onClick={() => void action("step")}
          >
            {step === "mail"
              ? "跳过或前往检查"
              : backToReview
                ? "保存并返回检查"
                : "保存并继续"}
            <ArrowRight size={16} />
          </Button>
        )}
      </div>
      <div className="setup-secondary">
        {data.completed ? (
          <Link className="text-link" to={ADMIN + "/"}>
            返回后台
          </Link>
        ) : (
          <button
            className="text-link"
            disabled={locked}
            onClick={() => void action("defer")}
          >
            {review ? "暂不开启，进入后台" : "稍后继续，进入后台"}
          </button>
        )}
        {review && !data.completed && resume(data.saved) !== "review" && (
          <Link className="text-link" to={base + "/" + resume(data.saved)}>
            继续设置
          </Link>
        )}
        {!review && (
          <Link className="text-link" to={base + "/review"}>
            <ClipboardCheck size={16} />
            营业检查
          </Link>
        )}
      </div>
    </Frame>
  );
}

function Workspace({ step }: { step: Step }) {
  const { generation } = useIdentity();
  const loc = useLocation();
  const query = useQuery({
    queryKey: ["setup", generation, loc.key],
    queryFn: () =>
      request<Setup>(
        "/admin/setup" + (step === "review" ? "?runtime=true" : ""),
      ),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (query.isPending) return <Loading label="正在读取营业设置" />;
  if (query.isError)
    return (
      <ErrorState
        message={query.error.message}
        retry={() => void query.refetch()}
      />
    );
  const data = query.data;
  if (step === "welcome" || step === "account")
    return (
      <Navigate
        to={base + "/" + (data.completed ? "review" : resume(data.saved))}
        replace
      />
    );
  return <Editor data={data} step={step} key={loc.key} />;
}

export default function SetupPage() {
  const { staff, customerReady, customer } = useIdentity();
  const { authReady } = useStore();
  const { step } = useParams();
  const current = steps.find((item) => item === step) || "welcome";
  if (DEMO) return <Navigate to="/u/" replace />;
  if (!authReady || !customerReady) return <Loading label="正在核实身份" />;
  if (staff?.isSuperAdmin) return <Workspace step={current} />;
  if (customer.authKind === "REGISTERED")
    return <Navigate to="/u/account" replace />;
  return <ClaimPage step={current} />;
}
