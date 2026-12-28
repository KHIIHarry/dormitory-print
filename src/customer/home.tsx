import { closedMessage } from "../lib/print-options";
import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  Check,
  ChevronDown,
  FileCheck2,
  FileText,
  Image,
  PackageCheck,
  Printer,
  Sparkles,
  Upload,
} from "lucide-react";
import { useStore } from "../lib/store";
import { DEMO, money } from "../lib/api";
import { SectionLink } from "../components/ui";
import { RefreshStatus } from "../components/feedback";
import { MotionFold } from "../components/motion-fold";
export function Home() {
  const { data, resources, refresh } = useStore();
  const configState = resources.config;
  const configReady = DEMO || !!configState?.hasData;
  const { config } = data;
  const [faq, setFaq] = useState<number | null>(0);
  const prices = config.prices;
  const colors = [prices.bwSingle != null && "黑白", prices.colorSingle != null && "彩色"].filter(Boolean).join(" / ");
  const duplex = prices.bwDuplex != null || prices.colorDuplex != null;
  const phoneOnly = config.phone && !config.wechat && !config.qrUrl;
  const faqs = [
    [
      "上传什么格式的文件比较好？",
      "优先上传 PDF，可以更好地保留原有排版。支持的文件格式与大小限制会在上传页面展示。",
    ],
    [
      "打印完成后怎么领取？",
      config.fulfillment?.pickupAvailable
        ? config.fulfillment.deliveryEnabled
          ? "下单时选择自取或预约配送，订单详情会显示本次领取安排。"
          : "下单后在订单详情查看自取地址，收到备妥通知后凭提取码领取。"
        : "下单时选择校园楼栋和开放的预约时段。管理员安排配送后，可在订单详情查看最新时间与领取地点。",
    ],
    [
      "可以在线支付吗？",
      "目前采用线下付款。提交订单后，请按订单详情中的联系方式向管理员提供提取码和金额，核对收款后安排打印。",
    ],
  ];
  if (configReady && config.serviceState === "PREPARING" && !configState?.error)
    return <main className="content-page">
      <section className="empty">
        <Printer size={42} />
        <h1>服务筹备中</h1><p>开放接单后，就可以在这里上传文件了。</p>
        <Link className="btn secondary" to="/u/account/login">账号登录</Link>
      </section>
    </main>;
  return (
    <main className="home-page">
      <section className="hero">
        <picture>
          <source
            media="(max-width: 767px)"
            srcSet="/assets/study-desk-mobile.webp"
          />
          <img
            className="hero-image"
            src="/assets/study-desk.webp"
            alt="蓝白兽人角色在书桌旁整理打印资料的手绘插画"
          />
        </picture>
        <div className="hero-shade" />
        <div className="open-status">
          <i className={configReady && config.serviceEnabled ? "" : "closed"} />
          {configState?.error ? "营业状态暂时无法读取" : !configReady
            ? "正在读取营业状态…"
            : config.serviceEnabled
              ? "正在营业，今天也为你认真打印"
              : closedMessage(config)}
        </div>
        <div className="hero-content">
          <h1>
            让打印，
            <br />
            成为简单的事<span>。</span>
          </h1>
          <Link className="hero-cta" to="/u/new">
            <img
              src="/assets/print-cta.webp"
              width={1214}
              height={437}
              alt="开始我的打印"
            />
          </Link>
        </div>
        <div className="hero-caption">
          <span>FOR EVERY PAGE OF YOUR CAMPUS LIFE</span>
          <b>一页一页，印下认真。</b>
        </div>
      </section>
      <div className="home-body">
        <div className="announcement">
          <span>
            <Bell size={16} />
            校园公告
          </span>
          <div style={{ flex: 1 }}>
            {configReady ? (
              <p>
                {config.announcement || `欢迎使用${config.serviceName || "宿舍打印"}，请留意开放时段。`}
              </p>
            ) : (
              <p>
                {configState?.error ? (
                  <>
                    公告暂时无法读取{" "}
                    <button
                      className="text-link"
                      onClick={() => void refresh()}
                    >
                      重试
                    </button>
                  </>
                ) : (
                  "正在读取校园公告…"
                )}
              </p>
            )}
            <RefreshStatus
              loading={!DEMO && !!configState?.loading}
              error={configReady ? configState?.error : undefined}
              retry={refresh}
              label="正在更新校园公告与价目"
            />
          </div>
          <Link to="/u/help" aria-label="查看服务说明">
            <ArrowUpRight size={18} />
          </Link>
        </div>
        <section className="services-section">
          <div className="section-heading">
            <h2>你需要打印什么？</h2>
            <span className="muted desktop-only">
              小小的纸张，装着大大的认真
            </span>
          </div>
          <div className="service-grid">
            <Link className="service-card" to="/u/new?type=document">
              <div className="service-icon">
                <FileText size={28} />
              </div>
              <div className="service-card-copy">
                <h3>A4 文档打印</h3>
                <p>课件 · 复习资料 · 论文报告</p>
                <span>{colors} · 单面{duplex && " / 双面"}</span>
              </div>
              <div className="service-card-tail">
                <b>
                  {!configReady
                    ? "—"
                    : (prices.bwSingle ?? prices.colorSingle) != null
                      ? money((prices.bwSingle ?? prices.colorSingle)!)
                      : "待配置"}
                  <small>/ 张起</small>
                </b>
                <span className="round-arrow">
                  <ArrowUpRight size={20} />
                </span>
              </div>
            </Link>
            {prices.photo != null && config.photoEnabled !== false && config.photoCalibrated !== false && <Link className="service-card" to="/u/new?type=photo">
              <div className="service-icon">
                <Image size={28} />
              </div>
              <div className="service-card-copy">
                <h3>5 寸照片打印</h3>
                <p>定格校园生活的每个瞬间</p>
                <span>自由裁剪 · 完整保留</span>
              </div>
              <div className="service-card-tail">
                <b>
                  {!configReady
                    ? "—"
                    : config.prices.photo !== null
                      ? money(config.prices.photo)
                      : "待配置"}
                  <small>/ 张</small>
                </b>
                <span className="round-arrow">
                  <ArrowUpRight size={20} />
                </span>
              </div>
            </Link>}
          </div>
        </section>
        <section className="home-workflow">
          <div className="section-heading">
            <h2>简单四步，纸上见</h2>
            <SectionLink to="/u/help">查看使用指南</SectionLink>
          </div>
          <div className="workflow-grid">
            {[
              { Icon: Upload, title: "上传文件" },
              { Icon: Printer, title: "设置与预览" },
              { Icon: FileCheck2, title: phoneOnly ? "电话确认" : "微信确认" },
              { Icon: PackageCheck, title: "安心收取" },
            ].map(({ Icon, title }, i) => (
              <div className="workflow-step" key={title}>
                <div className="workflow-icon">
                  <Icon size={23} aria-hidden="true" />
                  <b>{i + 1}</b>
                </div>
                <h3>{title}</h3>
              </div>
            ))}
          </div>
        </section>
        <section className="home-bottom">
          <div className="paper-note">
            <div className="paper-illustration">
              <div />
              <div />
              <div>
                <i />
                <i />
                <i />
                <i />
                <i />
              </div>
              <span>
                <Check size={18} />
              </span>
            </div>
            <div className="paper-note-copy">
              <h2>清晰，是我们的基本功。</h2>
              <Link to="/u/help" className="text-link">
                了解打印服务
                <ArrowRight size={16} />
              </Link>
            </div>
          </div>
          <div className="faq-block">
            <div className="section-heading">
              <h2>可能你还想知道</h2>
              <SectionLink to="/u/help">全部问题</SectionLink>
            </div>
            {faqs.map(([q, a], i) => (
              <div
                className={`faq-item ${faq === i ? "expanded" : ""}`}
                key={q}
              >
                <button
                  onClick={() => setFaq(faq === i ? null : i)}
                  aria-expanded={faq === i}
                >
                  {q}
                  <ChevronDown size={17} />
                </button>
                <MotionFold open={faq === i}>
                  <p>{a}</p>
                </MotionFold>
              </div>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
