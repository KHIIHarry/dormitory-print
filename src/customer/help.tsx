import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  ArrowRight,
  ChevronDown,
  ClipboardList,
  FileText,
  LifeBuoy,
  MessageCircle,
  Printer,
  ShieldCheck,
  User,
} from "lucide-react";
import { useStore } from "../lib/store";
import { DEMO, money } from "../lib/api";
import { SERVICE_PRICES } from "../lib/service-prices";
import {
  Button,
  CopyButton,
  Empty,
  LinkButton,
  Notice,
  PageHeading,
  Panel,
  SectionLink,
} from "../components/ui";
import { RefreshStatus } from "../components/feedback";
import { MotionFold } from "../components/motion-fold";
export function Help() {
  const { data, resources, refresh } = useStore();
  const configState = resources.config;
  const configReady = DEMO || !!configState?.hasData;
  const [open, setOpen] = useState<number | null>(0);
  const contact = useRef<HTMLElement>(null);
  const { hash } = useLocation();
  useEffect(() => {
    if (hash !== "#contact-admin") return;
    const frame = requestAnimationFrame(() => {
      contact.current?.scrollIntoView({ block: "center" });
      contact.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [hash, configReady]);
  const faqs = [
    [
      "哪些文件可以打印？",
      "建议优先上传 PDF，其他格式和纸张以当前开放的服务为准。请先解除文件密码，再上传并核对最终 PDF。",
    ],
    [
      "图片可以用 A4 纸打印吗？",
      "可以。选择 A4 纸会完整保留图片，等比居中排成一页。若开放 5 寸照片纸，也可以选择照片纸并设置裁剪与留白。",
    ],
    [
      "双面怎么计费？",
      "按每个分段的实际纸张数收费。每份奇数页会补一个空白背面，不与下一份共用纸张；不同分段各自计算。",
    ],
    [
      "可以只打印部分页面吗？",
      "可以。在打印设置中切换“高级分段”，输入例如 1-4,7,9-12。不打印的页面请点击“选择跳过打印页”勾选；其他页面必须添加到打印分段，避免漏印。",
    ],
    [
      "怎样付款和查看进度？",
      "提交订单后，将提取码、金额与微信昵称发送给管理员，线下付款。管理员确认收款后安排打印，可在订单详情查看进度。",
    ],
    [
      "配送送到房间吗？",
      "只配送到你选择的宿舍楼或教学楼公共区域，不填写楼层门牌。请关注最新配送安排与交付凭证。",
    ],
    [
      "可以修改订单吗？",
      "待确认时可以修改文件、打印参数、联系信息和楼栋，修改输出后需要重新预览。付款确认后仅在配送开始前可修改楼栋。",
    ],
    [
      "文件和信息会被离线保存吗？",
      "订单页面上的私有文件、联系方式、交付照片与定位不会进入离线缓存。订单专属链接是访问凭据，请自己妥善保管。",
    ],
  ];
  return (
    <main className="content-page">
      <PageHeading
        title="有什么可以帮到你？"
        description="把疑问留在这里，把资料放心交给我们。"
      />
      <div className="help-layout">
        <Panel>
          <h2>常见问题</h2>
          {faqs.map(([q, a], i) => (
            <div className="faq-item" key={q}>
              <button
                onClick={() => setOpen(open === i ? null : i)}
                aria-expanded={open === i}
              >
                {q}
                <ChevronDown size={17} />
              </button>
              <MotionFold open={open === i}>
                <p>{a}</p>
              </MotionFold>
            </div>
          ))}
        </Panel>
        <aside>
          <Panel title="打印价目">
            {!configReady && configState?.error && (
              <Notice type="error">
                <span role="alert">价目暂时无法读取：{configState.error}</span>{" "}
                <button className="text-link" onClick={() => void refresh()}>
                  重试
                </button>
              </Notice>
            )}
            <RefreshStatus
              loading={!DEMO && !!configState?.loading}
              error={configReady ? configState?.error : undefined}
              retry={refresh}
              label="正在读取打印价目"
            />
            <div className="price-rows service-price-rows">
              {SERVICE_PRICES.map(({ label, key, unit }) => (
                <div key={key}>
                  <span>{label}</span>
                  <b
                    className={
                      configReady && data.config.prices[key] === 0
                        ? "red-text"
                        : undefined
                    }
                  >
                    {!configReady
                      ? "—"
                      : data.config.prices[key] == null
                        ? "暂未配置"
                        : data.config.prices[key] === 0
                          ? "免费"
                          : `${money(data.config.prices[key]!)} / ${unit}`}
                  </b>
                </div>
              ))}
            </div>
          </Panel>
          <section
            id="contact-admin"
            tabIndex={-1}
            ref={contact}
            aria-label="联系管理员"
          >
            <Panel title="还需要帮助？">
              <p className="muted">
                联系管理员时，提供订单提取码，更方便我们帮你核查。
              </p>
              {!configReady ? (
                <p className="muted">
                  {configState?.error
                    ? "管理员联系方式暂时无法读取"
                    : "正在读取管理员联系方式…"}
                </p>
              ) : data.config.wechat ? (
                <CopyButton
                  text={data.config.wechat}
                  label="复制管理员微信号"
                />
              ) : data.config.phone ? <p>联系电话：{data.config.phone}</p>
              : data.config.qrUrl ? <img width="140" src={data.config.qrUrl} alt="微信二维码" /> : (
                <Notice>
                  管理员联系方式尚未配置，请通过校园服务渠道联系。
                </Notice>
              )}
            </Panel>
          </section>
        </aside>
      </div>
    </main>
  );
}
export function Profile() {
  const { data } = useStore();
  return (
    <main className="content-page profile-page">
      <PageHeading title="我的" />
      <Panel>
        <div className="profile-hero">
          <span className="profile-avatar">
            <User size={40} />
          </span>
          <div>
            <h2>你好，同学</h2>
            <p>认真生活的每一页，我们陪你打印。</p>
          </div>
        </div>
        <Notice>
          当前通过安全会话访问本机订单，无需注册。跨设备验证方式尚未开放，请保存订单专属链接。
        </Notice>
        <div className="profile-stats">
          <div>
            <strong>{data.orders.length}</strong>
            <span>我的订单</span>
          </div>
          <div>
            <strong>
              {
                data.orders.filter((o) => o.status === "PENDING_CONFIRMATION")
                  .length
              }
            </strong>
            <span>待确认</span>
          </div>
          <div>
            <strong>
              {data.orders.filter((o) => o.status === "DELIVERED").length}
            </strong>
            <span>已送达</span>
          </div>
        </div>
      </Panel>
      <Panel>
        <Link className="settings-link" to="/u/orders">
          <ClipboardList size={20} />
          <span>全部订单</span>
          <ArrowRight size={18} />
        </Link>
        <Link className="settings-link" to="/u/help">
          <LifeBuoy size={20} />
          <span>帮助与服务说明</span>
          <ArrowRight size={18} />
        </Link>
        <div className="settings-link">
          <ShieldCheck size={20} />
          <span>隐私保护</span>
          <small>私有信息不进入离线缓存</small>
        </div>
      </Panel>
      <p className="profile-version">DormPrint 宿舍打印 · V1.0</p>
    </main>
  );
}
