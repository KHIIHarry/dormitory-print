import { SearchSuggestions } from "../components/search-suggestions";
import { useEffect, useState, useRef, type CSSProperties } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  FileCheck2,
  MapPin,
  PackageCheck,
  RefreshCw,
  Search,
  ShieldCheck,
  Truck,
} from "lucide-react";
import { z } from "zod";
import { DEMO, useStore } from "../lib/store";
import { photoCrop, photoPaper } from "../lib/photo-layout";
import { parseRanges, pricingErrors } from "../lib/domain";
import { isUncertainSubmission, money, now } from "../lib/api";
import { formatDisplayTime } from "../lib/display-format";
import type { Order, Campus, FulfillmentMethod, Slot } from "../lib/types";
import { selectableBuildingsForCampus, slotsForCampus } from "../lib/campus";
import type { Artifact } from "../lib/artifacts";
import {
  Button,
  ErrorState,
  Field,
  FileRow,
  Loading,
  Modal,
  Notice,
  PageHeading,
  Panel,
  PriceRows,
  Steps,
} from "../components/ui";
import { TaskStatus } from "../components/feedback";
import { CampusMap } from "../components/campus-map";
import { SlotCardDetails } from "../components/delivery-slot-card";
import { MotionFold } from "../components/motion-fold";
import { DocPreview } from "../components/doc-preview";
import { growthRequest, useGrowthResource } from "../growth/client";
import { useIdentity } from "../growth/identity";
import { assertQuote } from "../growth/pricing";
import type { Coupon, PromotionIntent, Quote } from "../growth/types";
import { CustomerAuthForm } from "./account";
import { PickupLocationPanel } from "./pickup-location";
import { guestOrderLink, originalGuestAccessVersion } from "./guest-order-policy";
import {
  checkoutSignature,
  canAcknowledgeArtifact,
  allArtifactsAcknowledged,
  orderNoteSchema,
  demoPriceLines,
  quoteIsCurrent,
  sameArtifactAcks,
  slotCurrentlySelectable,
} from "./checkout";
import "./checkout.css";
const contactSchema = z.object({
  nickname: z
    .string()
    .trim()
    .min(1, "请填写微信昵称")
    .max(40, "昵称最多 40 字"),
  phone: z.string().regex(/^1[3-9]\d{9}$/, "请输入正确的 11 位手机号"),
  customerNote: orderNoteSchema,
});
const deliveryContactSchema = contactSchema.extend({
  building: z.string().min(1, "请选择目标楼栋"),
  slot: z.string().min(1, "请选择一个开放时段"),
});
const fulfillmentOptions = {
  DELIVERY: { label: "配送", description: "送到所选楼栋", icon: Truck },
  PICKUP: { label: "自取", description: "到指定地点自行领取", icon: PackageCheck },
};
type Preparation = {
  id: string;
  version: number;
  status: string;
  artifacts: Artifact[];
  quote?: Quote;
};
type CheckoutSnapshot = {
  preparationId: string;
  preparationVersion: number;
  artifacts: Artifact[];
  acks: string[];
  quote: Quote | null;
  generation: number;
  promotionIntent?: PromotionIntent;
  fulfillmentMethod?: FulfillmentMethod | null;
  name: string;
  phone: string;
  building: string;
  campus?: string;
  slot: string;
  customerNote?: string;
};
export function Review() {
  const { draft, editingOrderId } = useStore();
  return (
    <ReviewContent
      key={checkoutSignature(draft, editingOrderId || undefined)}
    />
  );
}
function ReviewContent() {
  const {
    draft,
    data,
    resources,
    setData,
    editingOrderId,
    toast,
    checkoutMemory,
    setCheckoutMemory,
    setSavedAccessLinks,
    refresh,
  } = useStore();
  const configReady = DEMO || !!resources.config?.hasData;
  const configReadyRef = useRef(configReady);
  const readinessEpoch = useRef(0);
  if (configReadyRef.current !== configReady) {
    configReadyRef.current = configReady;
    readinessEpoch.current++;
  }
  const [contentReadiness, setContentReadiness] = useState(-1);
  const hasStarted = useRef(false);
  const identity = useIdentity(),
    nav = useNavigate();
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const originalRef = useRef(data.orders.find((o) => o.id === editingOrderId));
  const original = originalRef.current;
  const signature = checkoutSignature(draft, editingOrderId || undefined);
  const signatureRef = useRef(signature);
  signatureRef.current = signature;
  const saved = checkoutMemory[signature] as CheckoutSnapshot | undefined;
  const fulfillment = data.config.fulfillment;
  const [preferredMethod, setPreferredMethod] = useState(saved?.fulfillmentMethod);
  const availableMethods: FulfillmentMethod[] = [];
  if (original) {
    availableMethods.push(original.fulfillmentMethod ?? "DELIVERY");
  } else {
    if (fulfillment?.deliveryEnabled ?? true) availableMethods.push("DELIVERY");
    if (fulfillment?.pickupEnabled && fulfillment.pickupAvailable)
      availableMethods.push("PICKUP");
  }
  const defaultMethod = data.config.prices.delivery === null && availableMethods.includes("PICKUP")
    ? "PICKUP"
    : availableMethods[0] ?? null;
  const method = preferredMethod && availableMethods.includes(preferredMethod)
    ? preferredMethod
    : defaultMethod;
  const methodRef = useRef(method);
  methodRef.current = method;
  const delivery = method === "DELIVERY";
  const hasMethod = method !== null;
  const revisionSlot = useGrowthResource<Slot>(
    !DEMO && delivery && original?.slotId
      ? `/orders/${encodeURIComponent(original.id)}/revision-slot`
      : null,
    30_000,
  );
  const acceptingOrders = (data.config.serviceEnabled && (fulfillment?.acceptingOrders ?? true)) ||
    (!!original && delivery && data.config.serviceState === "NO_SLOTS");
  const pickup = original ? original.pickupSnapshot : fulfillment?.pickup;
  const unpaidTimeoutMinutes = (data.config as { unpaidTimeoutMinutes?: number | null }).unpaidTimeoutMinutes;
  const unpaidDeadlineHint = original
    ? original.closeAt
      ? `收款截止时间仍为 ${formatDisplayTime(original.closeAt)}。`
      : "修改不延长原订单付款期限。"
    : typeof unpaidTimeoutMinutes === "number" && unpaidTimeoutMinutes > 0
    ? `提交后 ${unpaidTimeoutMinutes} 分钟内未确认收款，订单将自动关闭。`
    : "提交后请及时联系管理员确认收款。";
  const preparingId = useRef(saved?.preparationId || ""),
    prepVersion = useRef(saved?.preparationVersion || 1),
    prepState = useRef("");
  const mounted = useRef(true),
    sequence = useRef(0),
    quoteSequence = useRef(0),
    quoteLock = useRef(false),
    submissionLock = useRef(false),
    prepFlight = useRef<Promise<Preparation> | null>(null),
    preparationEpoch = useRef(0),
    restartAfterLogout = useRef(false);
  const [artifacts, setArtifacts] = useState<Artifact[]>(
      saved?.artifacts || [],
    ),
    [acks, setAcks] = useState<string[]>(saved?.acks || []);
  const artifactsRef = useRef(artifacts);
  artifactsRef.current = artifacts;
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [quoteError, setQuoteError] = useState(""),
    [quoteBusy, setQuoteBusy] = useState(false);
  const [contentGeneration, setContentGeneration] = useState(
    identity.generation,
  );
  const [quote, setQuote] = useState<Quote | null>(
    saved?.generation === identity.generation ? saved.quote : null,
  );
  const [promotionIntent, setPromotionIntent] = useState<PromotionIntent>(
    saved?.promotionIntent || { selectionMode: "AUTO" },
  );
  const quoteRef = useRef(quote);
  quoteRef.current = quote;
  const adoptForAccount = useRef<string | null>(null);
  const [confirmedQuote, setConfirmedQuote] = useState(""),
    [preview, setPreview] = useState<Artifact | null>(null),
    [loginOpen, setLoginOpen] = useState(false);
  const [name, setName] = useState(saved?.name || original?.nickname || ""),
    [phone, setPhone] = useState(saved?.phone || original?.phone || ""),
    [building, setBuilding] = useState(
      saved?.building || original?.locationId || "",
    ),
    [campus, setCampus] = useState(saved?.campus || ""),
    [slot, setSlot] = useState(saved?.slot || original?.slotId || ""),
    [customerNote, setCustomerNote] = useState(
      saved?.customerNote ?? original?.customerNote ?? "",
    );
  const [previewIntent, setPreviewIntent] = useState<"VIEW" | "CONFIRM">(
    "VIEW",
  );
  const [previewReady, setPreviewReady] = useState(false);
  const openPreview = (artifact: Artifact, intent: "VIEW" | "CONFIRM") => {
    setPreviewReady(false);
    setPreviewIntent(intent);
    setPreview(artifact);
  };
  const [search, setSearch] = useState(""),
    [fields, setFields] = useState<Record<string, string>>({}),
    [submitting, setSubmitting] = useState(false),
    [submissionIssue, setSubmissionIssue] = useState(""),
    [clock, setClock] = useState(Date.now());

  const revisionExpired = !!original?.closeAt && Date.parse(original.closeAt) <= clock;
  const retainedSlot = revisionSlot.data && revisionSlot.data.id === original?.slotId &&
    revisionSlot.data.selectable && !revisionExpired &&
    (!revisionSlot.data.endsAt || Date.parse(revisionSlot.data.endsAt) > clock)
    ? revisionSlot.data : null;
  // The public catalog deliberately excludes slots past cutoff. Never copy
  // this order-specific eligibility into the catalog used for new orders.
  const checkingOriginal = !!original && delivery && !DEMO && revisionSlot.loading;
  useEffect(() => {
    if (!slot || (!DEMO && !resources.slots?.hasData)) return;
    if (slot === original?.slotId && (checkingOriginal || revisionSlot.error)) return;
    if (!campus && building && !DEMO && !resources.buildings?.hasData) return;
    const selected = !DEMO && slot === original?.slotId
      ? retainedSlot
      : data.slots.find((item) => item.id === slot);
    const inferredCampus =
      !campus && building
        ? data.buildings.find((item) => item.id === building)?.campusId
        : undefined;
    const selectedCampusId = campus || inferredCampus;
    if (retainedSlot?.id === slot && retainedSlot.campusId === selectedCampusId) return;
    const revoke = () => {
      if (
        selected &&
        selectedCampusId &&
        selected.campusId === selectedCampusId &&
        slotCurrentlySelectable(selected)
      )
        return;
      setSlot("");
      setFields((current) => ({
        ...current,
        slot: "原时段已不可用，请重新选择。",
      }));
    };
    revoke();
    const remaining = selected?.cutoffAt
      ? Date.parse(selected.cutoffAt) - Date.now()
      : NaN;
    const timer =
      Number.isFinite(remaining) && remaining > 0
        ? setTimeout(revoke, Math.min(remaining + 1, 2147483647))
        : undefined;
    const visible = () => {
      if (document.visibilityState === "visible") revoke();
    };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", visible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", visible);
    };
  }, [
    slot,
    campus,
    building,
    original?.slotId,
    retainedSlot,
    checkingOriginal,
    revisionSlot.error,
    data.buildings,
    data.slots,
    resources.slots?.hasData,
    resources.buildings?.hasData,
  ]);

  useEffect(() => {
    if (!data.campuses.length) return;
    const known = data.campuses.find((item) => item.id === campus);
    if (campus && (!known || !known.selectionEnabled)) {
      setCampus("");
      setBuilding("");
      return;
    }
    if (!campus && building) {
      const location = data.buildings.find((item) => item.id === building);
      const owner = location?.campusId
        ? data.campuses.find((item) => item.id === location.campusId)
        : undefined;
      if (owner?.selectionEnabled) setCampus(owner.id);
    }
  }, [building, campus, data.buildings, data.campuses]);

  useEffect(() => {
    if (!building || (!DEMO && !resources.buildings?.hasData)) return;
    // Wait for campus inference when restoring a draft without an explicit campus.
    if (
      !campus &&
      data.buildings.some(
        (item) =>
          item.id === building &&
          item.campusId &&
          data.campuses.some(
            (c) => c.id === item.campusId && c.selectionEnabled,
          ),
      )
    )
      return;
    if (
      !selectableBuildingsForCampus(data.buildings, campus).some(
        (item) => item.id === building,
      )
    ) {
      setBuilding("");
      setFields((current) => ({
        ...current,
        building: "原楼栋已不可选，请重新选择；其他填写已保留。",
      }));
    }
  }, [
    building,
    campus,
    data.buildings,
    data.campuses,
    resources.buildings?.hasData,
  ]);

  const selectCampus = (next: Campus) => {
    if (!next.selectionEnabled) return;
    setCampus(next.id);
    if (next.id !== campus) setSlot("");
    setSearch("");
    setFields((current) => ({ ...current, campus: "", slot: "" }));
    const currentBuilding = data.buildings.find((item) => item.id === building);
    if (
      building &&
      (!currentBuilding ||
        !currentBuilding.enabled ||
        currentBuilding.campusId !== next.id)
    )
      setBuilding("");
  };

  const selectBuilding = (next: string) => {
    setBuilding(next);
    setFields((current) => ({ ...current, building: "" }));
    const location = data.buildings.find((item) => item.id === next);
    if (location?.campusId) setCampus(location.campusId);
  };

  const verified =
    identity.customer.authKind === "REGISTERED" &&
    !!identity.customer.account?.verified;
  const coupons = useGrowthResource<{ items: Coupon[] }>(
    verified &&
      (!original || original.ownerAccountId === identity.customer.account?.id)
      ? "/customer/coupons"
      : null,
  );
  const current = () => mounted.current;
  const [priceChanged, setPriceChanged] = useState(false);
  const acceptQuote = (next: Quote) => {
    const valid = assertQuote(next);
    const previous = quoteRef.current;
    setPriceChanged(!!previous && previous.priceVersion !== valid.priceVersion);
    setQuote(valid);
    quoteRef.current = valid;
    setConfirmedQuote("");
    setClock(Date.now());
  };
  const prepare = async () => {
    const fulfillmentMethod = methodRef.current;
    if (!configReadyRef.current || !fulfillmentMethod) return;
    const configEpoch = readinessEpoch.current;
    const seq = ++sequence.current,
      generation = identityRef.current.generation,
      epoch = preparationEpoch.current;
    let flight: Promise<Preparation> | null = null;
    quoteSequence.current++;
    quoteLock.current = false;
    setQuoteBusy(false);
    setBusy(true);
    setError("");
    setQuoteError("");
    setConfirmedQuote("");
    try {
      const invalid = draft.flatMap((f) => pricingErrors(f, data.config));
      if (invalid.length) throw new Error(invalid.join("；"));
      if (!prepFlight.current)
        prepFlight.current = (async () => {
          let result: Preparation;
          if (preparingId.current) {
            if (prepState.current === "FAILED")
              await growthRequest(
                `/preparations/${preparingId.current}/retry`,
                { method: "POST", body: {} },
              );
            result = await growthRequest<Preparation>(
              `/preparations/${preparingId.current}`,
            );
          } else if (DEMO) {
            const module = await import("../lib/artifacts");
            const generated = await module.generateDemoArtifacts(
              draft,
              data.config,
            );
            if (
              epoch !== preparationEpoch.current ||
              generation !== identityRef.current.generation ||
              !configReadyRef.current ||
              configEpoch !== readinessEpoch.current
            )
              throw new Error("结算身份已变更，请重新准备");
            result = await growthRequest<Preparation>("/preparations", {
              method: "POST",
              body: {
                id: crypto.randomUUID(),
                lines: demoPriceLines(draft, data.config),
                artifacts: generated,
                replacesOrderId: original?.id,
                expectedOrderVersion: original?.version,
                checkoutAccountId: original?.checkoutAccountId || null,
                fulfillmentMethod,
                promotionIntent: { selectionMode: "AUTO" },
              },
            });
          } else {
            const files = draft.map((f) =>
              f.kind === "DOCUMENT"
                ? {
                    clientFileId: f.id,
                    assetId: f.assetId,
                    kind: f.kind,
                    segments: f.segments.map((s) => ({
                      clientSegmentId: s.id,
                      ranges: parseRanges(s.range, f.pages),
                      colorMode: s.colorMode,
                      sides: s.sides,
                      flip: s.flip,
                      copies: s.copies,
                    })),
                    excludedPages: f.excludedPages,
                    bindingType: f.bindingType,
                    ...(f.bindingType === "PAPERCLIP"
                      ? { paperclipCount: f.paperclipCount }
                      : {}),
                  }
                : {
                    clientFileId: f.id,
                    assetId: f.assetId,
                    kind: f.kind,
                    copies: f.photo.copies,
                    orientation: f.photo.orientation,
                    fit: f.photo.fit,
                    rotationDegrees: f.photo.rotationDegrees,
                    crop:
                      f.photo.fit === "CONTAIN"
                        ? null
                        : (() => {
                            const paper = photoPaper(f, data.config);
                            const turn = f.photo.rotationDegrees % 180 !== 0;
                            return photoCrop(
                              turn
                                ? f.photo.sourceHeight || 1
                                : f.photo.sourceWidth || 1,
                              turn
                                ? f.photo.sourceWidth || 1
                                : f.photo.sourceHeight || 1,
                              paper.printWidth,
                              paper.printHeight,
                              f.photo.zoom,
                              f.photo.x,
                              f.photo.y,
                            );
                          })(),
                  },
            );
            result = await growthRequest<Preparation>("/preparations", {
              method: "POST",
              body: {
                files,
                replacesOrderId: original?.id,
                expectedOrderVersion: original?.version,
                fulfillmentMethod,
                promotionIntent: { selectionMode: "AUTO" },
              },
            });
          }
          if (
            epoch !== preparationEpoch.current ||
            generation !== identityRef.current.generation ||
            !configReadyRef.current ||
            configEpoch !== readinessEpoch.current
          )
            throw new Error("结算身份已变更，请重新准备");
          preparingId.current = result.id;
          prepState.current = result.status;
          for (
            let attempt = 0;
            ["QUEUED", "PROCESSING"].includes(result.status) && attempt < 40;
            attempt++
          ) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            if (
              !current() ||
              epoch !== preparationEpoch.current ||
              generation !== identityRef.current.generation ||
              !configReadyRef.current ||
              configEpoch !== readinessEpoch.current
            )
              throw new Error("准备页面已关闭，请重新打开");
            result = await growthRequest<Preparation>(
              `/preparations/${result.id}`,
            );
            if (
              !current() ||
              epoch !== preparationEpoch.current ||
              generation !== identityRef.current.generation ||
              !configReadyRef.current ||
              configEpoch !== readinessEpoch.current
            )
              throw new Error("结算身份已变更，请重新准备");
            prepState.current = result.status;
          }
          if (result.status === "FAILED")
            throw new Error(
              "最终 PDF 生成失败，可重试当前任务，不会创建新准备单",
            );
          if (result.status !== "READY")
            throw new Error(
              "最终 PDF 仍在处理中，稍后重试将读取同一个准备任务",
            );
          return result;
        })();
      flight = prepFlight.current;
      const result = await flight;
      if (
        !current() ||
        seq !== sequence.current ||
        generation !== identityRef.current.generation ||
        !configReadyRef.current ||
        configEpoch !== readinessEpoch.current
      )
        return;
      if (!result.quote)
        throw new Error(
          "CLIENT_UPGRADE_REQUIRED：准备单缺少完整报价，请升级客户端或重新准备",
        );
      if (!result.artifacts?.length)
        throw new Error("准备单尚无可确认的最终 PDF");
      const previousArtifacts = artifactsRef.current;
      setAcks((previous) =>
        sameArtifactAcks(previousArtifacts, result.artifacts, previous),
      );
      setArtifacts(result.artifacts);
      artifactsRef.current = result.artifacts;
      prepVersion.current = result.version;
      acceptQuote(result.quote);
      setContentGeneration(generation);
      setContentReadiness(configEpoch);
    } catch (e) {
      if (
        current() &&
        seq === sequence.current &&
        generation === identityRef.current.generation &&
        configReadyRef.current &&
        configEpoch === readinessEpoch.current
      )
        setError((e as Error).message);
    } finally {
      if (prepFlight.current === flight) prepFlight.current = null;
      if (current() && seq === sequence.current) setBusy(false);
    }
  };
  const refreshQuote = async (
    intent: PromotionIntent = { selectionMode: "AUTO" },
    adopt: boolean | "withdraw" = false,
    fulfillmentMethod = methodRef.current,
  ) => {
    if (
      !configReadyRef.current ||
      !fulfillmentMethod ||
      !preparingId.current ||
      quoteLock.current ||
      submissionLock.current
    )
      return;
    quoteLock.current = true;
    const configEpoch = readinessEpoch.current;
    const seq = ++quoteSequence.current,
      generation = identityRef.current.generation;
    setPromotionIntent(intent);
    setQuoteBusy(true);
    setQuoteError("");
    setConfirmedQuote("");
    try {
      const path = `/preparations/${encodeURIComponent(preparingId.current)}`;
      const response = await growthRequest<Quote | Preparation>(
        `${path}/${adopt === "withdraw" ? "withdraw-checkout" : adopt ? "adopt-checkout" : "requote"}`,
        {
          method: "POST",
          body: adopt
            ? { expectedVersion: prepVersion.current, confirm: true }
            : { promotionIntent: intent, fulfillmentMethod },
        },
      );
      if (
        !current() ||
        seq !== quoteSequence.current ||
        generation !== identityRef.current.generation ||
        !configReadyRef.current ||
        configEpoch !== readinessEpoch.current
      )
        return;
      const prepared = await growthRequest<Preparation>(path);
      if (
        !current() ||
        seq !== quoteSequence.current ||
        generation !== identityRef.current.generation ||
        !configReadyRef.current ||
        configEpoch !== readinessEpoch.current
      )
        return;
      const next = "quote" in response ? response.quote : (response as Quote);
      if (!next) throw new Error("服务端尚未返回完整新报价");
      if ((next.fulfillmentMethod ?? "DELIVERY") !== fulfillmentMethod)
        throw new Error("领取方式已变更，请重新获取报价");
      prepVersion.current = prepared.version;
      if (prepared.artifacts?.length) {
        const previousArtifacts = artifactsRef.current;
        setAcks((previous) =>
          sameArtifactAcks(previousArtifacts, prepared.artifacts, previous),
        );
        setArtifacts(prepared.artifacts);
        artifactsRef.current = prepared.artifacts;
      }
      acceptQuote(next);
      setContentGeneration(generation);
      setContentReadiness(configEpoch);
    } catch (e) {
      if (
        current() &&
        seq === quoteSequence.current &&
        generation === identityRef.current.generation &&
        configReadyRef.current &&
        configEpoch === readinessEpoch.current
      )
        setQuoteError((e as Error).message);
    } finally {
      if (current() && seq === quoteSequence.current) {
        quoteLock.current = false;
        setQuoteBusy(false);
      }
    }
  };
  const refreshQuoteRef = useRef(refreshQuote);
  refreshQuoteRef.current = refreshQuote;
  useEffect(() => {
    mounted.current = true;
    return () => {
      preparationEpoch.current++;
      prepFlight.current = null;
      mounted.current = false;
      sequence.current++;
      quoteSequence.current++;
    };
  }, []);
  const previousGeneration = useRef(identity.generation);
  useEffect(() => {
    if (previousGeneration.current === identity.generation) return;
    previousGeneration.current = identity.generation;
    preparationEpoch.current++;
    prepFlight.current = null;
    quoteLock.current = false;
    setBusy(false);
    sequence.current++;
    quoteSequence.current++;
    setConfirmedQuote("");
    setPreview(null);
    setSubmissionIssue("");
    setError("");
    setQuoteError("");
    setQuote(null);
    quoteRef.current = null;
    restartAfterLogout.current = false;
  }, [identity.generation]);
  useEffect(() => {
    if (!configReady) {
      preparationEpoch.current++;
      sequence.current++;
      quoteSequence.current++;
      prepFlight.current = null;
      quoteLock.current = false;
      setBusy(false);
      setQuoteBusy(false);
      setError("");
      setQuoteError("");
      setConfirmedQuote("");
      setPreview(null);
      return;
    }
    if (!draft.length || !hasMethod) return;
    if (hasStarted.current && preparingId.current) {
      setBusy(false);
      void refreshQuoteRef.current({ selectionMode: "AUTO" });
    } else void prepare();
    hasStarted.current = true;
  }, [configReady, hasMethod, identity.generation]);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const logout = () => {
      preparationEpoch.current++;
      setSubmissionIssue("");
      restartAfterLogout.current = true;
      sequence.current++;
      quoteSequence.current++;
      preparingId.current = "";
      prepVersion.current = 1;
      prepFlight.current = null;
      setQuote(null);
      quoteRef.current = null;
      setArtifacts([]);
      artifactsRef.current = [];
      setAcks([]);
      setConfirmedQuote("");
      setLoginOpen(false);
      setPreview(null);
      setPromotionIntent({ selectionMode: "AUTO" });
      quoteLock.current = false;
      setQuoteBusy(false);
    };
    window.addEventListener("dormprint:customer-logout", logout);
    return () =>
      window.removeEventListener("dormprint:customer-logout", logout);
  }, [signature]);
  useEffect(() => {
    if (!preparingId.current || !artifacts.length) return;
    setCheckoutMemory((memory) => ({
      ...memory,
      [signature]: {
        preparationId: preparingId.current,
        preparationVersion: prepVersion.current,
        artifacts,
        acks,
        quote,
        generation: identity.generation,
        promotionIntent,
        fulfillmentMethod: method,
        name,
        phone,
        building,
        campus,
        slot,
        customerNote,
      } satisfies CheckoutSnapshot,
    }));
  }, [
    signature,
    artifacts,
    acks,
    quote,
    identity.generation,
    promotionIntent,
    method,
    name,
    phone,
    building,
    campus,
    slot,
    customerNote,
    setCheckoutMemory,
  ]);
  const quoteMatchesMethod = !!quote && (quote.fulfillmentMethod ?? "DELIVERY") === method;
  useEffect(() => {
    if (!configReady || !method || !quote || quoteMatchesMethod || busy || quoteBusy || quoteError || submitting) return;
    void refreshQuoteRef.current(promotionIntent);
  }, [configReady, method, quote, quoteMatchesMethod, busy, quoteBusy, quoteError, submitting, promotionIntent]);
  useEffect(() => {
    if (!verified) {
      adoptForAccount.current = null;
      return;
    }
    const accountId = identity.customer.account?.id;
    if (original || !accountId || !quote || !quoteMatchesMethod || quoteBusy || submitting) return;
    if (quote.checkoutAccountId === accountId) return;
    if (adoptForAccount.current === accountId) return;
    adoptForAccount.current = accountId;
    void refreshQuote({ selectionMode: "AUTO" }, true);
  }, [
    verified,
    original,
    quote,
    quoteMatchesMethod,
    quoteBusy,
    submitting,
    identity.customer.account?.id,
  ]);
  if (!draft.length) return <Navigate to="/u/new" replace />;
  const contentCurrent =
    configReady &&
    contentGeneration === identity.generation &&
    contentReadiness === readinessEpoch.current;
  const expired = !quoteIsCurrent(quote, clock);
  const accountAdopted =
    !!quote?.checkoutAccountId &&
    quote.checkoutAccountId === identity.customer.account?.id;
  const hasCampusChoices = data.campuses.length > 0;
  const selectedCampus = data.campuses.find((item) => item.id === campus);
  const activeCampus = selectedCampus?.selectionEnabled
    ? selectedCampus
    : undefined;
  const campusSlots = slotsForCampus(data.slots, activeCampus?.id);
  const selectableSlots = revisionExpired ? [] : campusSlots.filter((item) =>
    slotCurrentlySelectable(item, clock) &&
      (!original || DEMO || item.id !== original.slotId),
  );
  if (retainedSlot && activeCampus && retainedSlot.campusId === activeCampus.id)
    selectableSlots.unshift(retainedSlot);
  const refreshSlots = () => {
    void revisionSlot.reload();
    void refresh();
  };
  const campusBuildings = selectableBuildingsForCampus(
    data.buildings,
    activeCampus?.id,
  );
  const visibleBuildings = campusBuildings.filter((item) =>
    item.name.includes(search),
  );
  const mapUrl = activeCampus?.mapUrl || data.config.mapUrl;

  const submit = async () => {
    if (
      !configReadyRef.current ||
      !contentCurrent ||
      submissionLock.current ||
      submissionIssue ||
      busy ||
      error
    )
      return;
    if (!method) return;
    if (delivery && !activeCampus) {
      const message =
        campus && selectedCampus && !selectedCampus.selectionEnabled
          ? "该校区暂未开放选点，请选择其他校区"
          : "请选择校区";
      setFields({ campus: message });
      requestAnimationFrame(() => {
        const target = document.querySelector<HTMLElement>(
          '[data-checkout-field="campus"]',
        );
        target?.scrollIntoView({ behavior: "smooth", block: "center" });
        target?.focus({ preventScroll: true });
      });
      return;
    }
    const result = (delivery ? deliveryContactSchema : contactSchema).safeParse({
      nickname: name,
      phone,
      building,
      slot,
      customerNote,
    });
    if (!result.success) {
      const nextFields = Object.fromEntries(
        result.error.issues.map((i) => [i.path[0], i.message]),
      );
      setFields(nextFields);
      const first = result.error.issues[0]?.path[0];
      requestAnimationFrame(() => {
        const target =
          typeof first === "string"
            ? document.querySelector<HTMLElement>(
                `[data-checkout-field="${first}"]`,
              )
            : null;
        target?.scrollIntoView({ behavior: "smooth", block: "center" });
        target?.focus({ preventScroll: true });
      });
      return;
    }
    if (
      delivery && ((!DEMO && !resources.buildings?.hasData) ||
      !campusBuildings.some((item) => item.id === building))
    ) {
      setFields({ building: "请选择当前校区可用的楼栋" });
      return;
    }
    setFields({});
    if (
      !quote ||
      !quoteMatchesMethod ||
      !quoteIsCurrent(quote) ||
      confirmedQuote !== quote.id ||
      quoteBusy ||
      quoteError
    ) {
      toast("请取得最新报价并明确确认本次应付金额", "warning");
      return;
    }
    if (!allArtifactsAcknowledged(artifacts, acks)) {
      toast("请逐项检查并确认全部最终 PDF", "warning");
      return;
    }
    if (!acceptingOrders) {
      toast("当前已暂停接单，请稍后重试", "warning");
      return;
    }
    if (delivery && !selectableSlots.some((s) => s.id === slot)) {
      toast("原预约时段已截单、封批或关闭，请重新选择可预约时段", "warning");
      return;
    }
    if (original && original.status !== "PENDING_CONFIRMATION") {
      toast("订单已确认付款，不能继续修改内容", "warning");
      return;
    }
    const submittedQuote = quote,
      submittedGeneration = identity.generation,
      submittedSignature = signature,
      submittedConfigEpoch = readinessEpoch.current;
    submissionLock.current = true;
    setSubmitting(true);
    try {
      let order: Order;
      let issuedToken: string | undefined;
      if (DEMO) {
        const orderId = original?.id || crypto.randomUUID();
        const reservation = await growthRequest<{
          ownerPrincipalId: string;
          accessToken?: string;
        }>("/__demo/reserve", {
          method: "POST",
          body: {
            preparationId: preparingId.current,
            orderId,
            wechatNickname: name,
            quoteId: quote.id,
            expectedVersion: prepVersion.current,
          },
        });
        issuedToken = reservation.accessToken;
        order = {
          id: orderId,
          pickupCode:
            original?.pickupCode ||
            Array.from(
              crypto.getRandomValues(new Uint8Array(5)),
              (n) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[n % 32],
            ).join(""),
          version: (original?.version || 0) + 1,
          contentRevision: (original?.contentRevision || 0) + 1,
          status: "PENDING_CONFIRMATION",
          nickname: name,
          phone,
          locationId: delivery ? building : "",
          slotId: delivery ? slot : "",
          fulfillmentMethod: method,
          pickupSnapshot: delivery ? null : pickup,
          createdAt: original?.createdAt || now(),
          totalCents: submittedQuote.totalCents,
          quote: submittedQuote,
          currentQuoteId: submittedQuote.id,
          checkoutAccountId: submittedQuote.checkoutAccountId,
          checkoutAuthKind:
            original?.checkoutAuthKind ||
            (submittedQuote.checkoutAccountId ? "REGISTERED" : "ANONYMOUS"),
          ownerPrincipalId: reservation.ownerPrincipalId,
          ownerAccountId: original
            ? original.ownerAccountId
            : submittedQuote.checkoutAccountId || undefined,
          files: draft.map((f) => {
            const a = artifacts.find((a) => a.fileId === f.id);
            return {
              ...f,
              artifactId: a?.id,
              sha256: a?.sha256,
              pdfUrl: a?.url,
              finalArtifacts: artifacts.filter((a) => a.fileId === f.id),
              taskResults: {},
            };
          }),
          packingStatus: "BLOCKED",
          addressReview: false,
          note: original?.note || "",
          customerNote: result.data.customerNote,
          priority: false,
          history: [
            {
              title: original ? "订单内容已修订" : "订单已提交",
              time: now(),
              description:
                submittedQuote.totalCents === 0
                  ? "等待管理员人工确认零元结算"
                  : "等待核对微信付款",
            },
            ...(original?.history || []),
          ],
          allowedActions: [
            "ORDER_REVISE_PENDING",
            "ORDER_CANCEL_PENDING",
            ...(delivery ? ["ORDER_CHANGE_LOCATION_PRE_DELIVERY"] : []),
          ],
        };
      } else {
        const response = await growthRequest<{
          order: Order;
          accessToken?: string;
        }>(
          original
            ? `/orders/${encodeURIComponent(original.id)}/revisions`
            : "/orders",
          {
            method: "POST",
            body: {
              expectedVersion: original?.version,
              preparationId: preparingId.current,
              quoteId: submittedQuote.id,
              previewAcks: artifacts.map((a) => ({
                artifactId: a.id,
                sha256: a.sha256,
              })),
              contact: { wechatNickname: name, phone },
              fulfillmentMethod: method,
              ...(delivery ? { locationId: building, slotId: slot } : {}),
              customerNote: result.data.customerNote,
            },
          },
        );
        order = {
          ...response.order,
          locationId: response.order.locationId ?? "",
          slotId: response.order.slotId ?? "",
        };
        issuedToken = response.accessToken;
      }
      if (
        !current() ||
        identityRef.current.generation !== submittedGeneration ||
        signatureRef.current !== submittedSignature
      )
        return;
      if (
        !configReadyRef.current ||
        submittedConfigEpoch !== readinessEpoch.current
      ) {
        setSubmissionIssue(
          "提交期间服务配置已变更，结果待核实，请先在订单列表核对是否已生成订单，避免重复下单。",
        );
        return;
      }
      if (
        issuedToken &&
        !order.ownerAccountId &&
        order.accessKind !== "OWNER"
      ) {
        setSavedAccessLinks((links) => ({
          ...links,
          [order.id]: {
            url: guestOrderLink(window.location.origin, order.id, issuedToken),
            version: originalGuestAccessVersion,
          },
        }));
      }
      if (order.totalCents !== submittedQuote.totalCents)
        throw new Error("订单金额与已确认报价不一致，请重新核对订单状态");
      setData((s) => ({
        ...s,
        orders: [order, ...s.orders.filter((o) => o.id !== order.id)],
      }));
      setCheckoutMemory((memory) => {
        const next = { ...memory };
        delete next[signature];
        return next;
      });
      if (!original && accountAdopted && !identity.customer.account?.displayName) {
        // A refresh failure must never be reported as an order submission failure.
        void identity.refreshCustomer().catch(() => {});
        if (identity.staff) void identity.refreshStaff();
      }
      nav(`/u/orders/${order.id}/contact`);
    } catch (e) {
      if (
        !current() ||
        identityRef.current.generation !== submittedGeneration ||
        signatureRef.current !== submittedSignature
      )
        return;
      if (
        !configReadyRef.current ||
        submittedConfigEpoch !== readinessEpoch.current
      ) {
        setSubmissionIssue(
          "提交期间服务配置已变更，结果待核实，请先在订单列表核对是否已生成订单，避免重复下单。",
        );
        return;
      }
      if (isUncertainSubmission(e)) {
        setSubmissionIssue(
          "提交结果待核实，请先在订单列表核对是否已生成订单，避免重复下单。",
        );
      } else if ((e as { code?: string }).code?.startsWith("SLOT_")) {
        setSlot("");
        setFields((current) => ({ ...current, slot: (e as Error).message }));
        refreshSlots();
        requestAnimationFrame(() => {
          const target = document.querySelector<HTMLElement>(
            '[data-checkout-field="slot"]',
          );
          target?.scrollIntoView({ behavior: "smooth", block: "center" });
          target?.focus({ preventScroll: true });
        });
      } else {
        toast((e as Error).message, "error");
        setConfirmedQuote("");
        setQuoteError((e as Error).message);
      }
    } finally {
      submissionLock.current = false;
      if (current()) setSubmitting(false);
    }
  };
  return (
    <main className="flow-page">
      <Link to="/u/new/settings" className="back-link">
        <ArrowLeft size={17} />
        返回打印设置
      </Link>
      <PageHeading
        title={original ? "确认订单修改" : "最后检查一下，就可以下单了"}
        description="确认打印效果和领取方式。"
      />
      <Steps step={2} />
      <div className="checkout-layout">
        <div className="checkout-main">
          <Panel
            title="确认最终打印文件"
            action={
              <span className="soft-tag">{artifacts.length} 个独立任务</span>
            }
          >
            {configReady && !hasMethod ? (
              <Notice>有可用的领取方式后，即可准备最终打印文件。</Notice>
            ) : !configReady ||
            busy ||
            (!contentCurrent && !error && !quoteError) ? (
              <Loading
                label={!configReady ? "正在读取打印服务配置…" : undefined}
              />
            ) : error || (!contentCurrent && quoteError) ? (
              <ErrorState message={error || quoteError} retry={prepare} />
            ) : (
              artifacts.map((a) => {
                const file = draft.find((f) => f.id === a.fileId)!;
                return (
                  <div
                    className={`artifact-row ${acks.includes(a.id) ? "confirmed" : ""}`}
                    key={a.id}
                  >
                    <FileRow
                      file={file}
                      action={
                        <button
                          className="text-button"
                          onClick={() => openPreview(a, "VIEW")}
                        >
                          查看最终 PDF
                          <ChevronRight size={15} />
                        </button>
                      }
                    />
                    <div className="artifact-info">
                      <span>{a.range} 页</span>
                      <span>
                        {a.color === "BW" ? "黑白" : "彩色"} ·{" "}
                        {a.sides === "DUPLEX" ? "双面" : "单面"}
                      </span>
                      <span>
                        {a.copies} 份 · {a.pages} PDF 页 · {a.sheets} 张纸
                      </span>
                    </div>
                    {a.blankBacks > 0 && (
                      <p className="form-hint">
                        每份奇数页后补空白背面，共 {a.blankBacks}{" "}
                        页，不额外按张收费。
                      </p>
                    )}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={acks.includes(a.id)}
                        onChange={(e) => {
                          if (e.target.checked) openPreview(a, "CONFIRM");
                          else setAcks((s) => s.filter((id) => id !== a.id));
                        }}
                      />
                      <span>我已检查这份最终 PDF，确认打印设置</span>
                    </label>
                    <small className="hash-label">
                      SHA-256 · {a.sha256.slice(0, 18)}…
                    </small>
                  </div>
                );
              })
            )}
          </Panel>
          <Panel title="本次结算与优惠">
            <div className="checkout-promotion-stack">
              {original ? (
                <Notice>
                  沿用原订单的优惠权限。
                </Notice>
              ) : (
                <>
                  {verified ? (
                    <>
                      <Notice>
                        {accountAdopted
                          ? "本次结算使用当前账号，账号优惠券已生效。"
                          : "正在更新账号优惠…"}
                      </Notice>
                      {!accountAdopted && quoteError && (
                        <Button
                          variant="secondary"
                          disabled={
                            !configReady ||
                            busy ||
                            quoteBusy ||
                            submitting ||
                            !quote
                          }
                          onClick={() => {
                            adoptForAccount.current = null;
                            void refreshQuote({ selectionMode: "AUTO" }, true);
                          }}
                        >
                          重新关联账号并报价
                        </Button>
                      )}
                    </>
                  ) : (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => setLoginOpen(true)}
                    >
                      登录 / 注册以使用账号优惠
                    </Button>
                  )}
                  {verified && coupons.loading && (
                    <Notice>正在加载账号优惠券…</Notice>
                  )}
                  {verified && coupons.error && (
                    <ErrorState
                      message={coupons.error}
                      retry={coupons.reload}
                    />
                  )}
                  <Field label="优惠选择">
                    <select
                      disabled={
                        !configReady ||
                        busy ||
                        quoteBusy ||
                        submitting ||
                        !quote
                      }
                      value={
                        promotionIntent.selectionMode === "SPECIFIC_COUPON"
                          ? `coupon:${promotionIntent.couponGrantId || ""}`
                          : promotionIntent.selectionMode || "AUTO"
                      }
                      onChange={(e) => {
                        const value = e.target.value;
                        void refreshQuote(
                          value.startsWith("coupon:")
                            ? {
                                selectionMode: "SPECIFIC_COUPON",
                                couponGrantId: value.slice(7),
                              }
                            : { selectionMode: value as "AUTO" | "NO_COUPON" },
                        );
                      }}
                    >
                      <option value="AUTO">自动选择最优优惠</option>
                      <option value="NO_COUPON">不使用优惠券</option>
                      {accountAdopted &&
                        coupons.data?.items.map((coupon) => (
                          <option
                            value={`coupon:${coupon.couponGrantId}`}
                            key={coupon.couponGrantId}
                            disabled={
                              coupon.status !== "AVAILABLE" ||
                              coupon.riskHold === "FROZEN" ||
                              (!!coupon.validUntil &&
                                Date.parse(coupon.validUntil) <= Date.now())
                            }
                          >
                            {coupon.name} · {money(coupon.amountCents)} · 满{" "}
                            {money(coupon.minSpendCents)} ·{" "}
                            {coupon.service === "ALL"
                              ? "全部服务"
                              : coupon.service === "A4"
                                ? "A4打印"
                                : "照片"}
                            {coupon.riskHold === "FROZEN"
                              ? " · 已冻结"
                              : coupon.status !== "AVAILABLE"
                                ? ` · ${coupon.status}`
                                : ""}
                          </option>
                        ))}
                    </select>
                  </Field>
                </>
              )}
              {original &&
                verified &&
                original.ownerAccountId === identity.customer.account?.id && (
                  <Field
                    label="重新选择优惠"
                    hint="不用券仍可享满量优惠。修订后会更新预约，请确认新金额。"
                  >
                    <select
                      disabled={
                        !configReady ||
                        busy ||
                        quoteBusy ||
                        submitting ||
                        !quote
                      }
                      value={
                        promotionIntent.selectionMode === "SPECIFIC_COUPON"
                          ? `coupon:${promotionIntent.couponGrantId}`
                          : promotionIntent.selectionMode || "AUTO"
                      }
                      onChange={(e) =>
                        void refreshQuote(
                          e.target.value.startsWith("coupon:")
                            ? {
                                selectionMode: "SPECIFIC_COUPON",
                                couponGrantId: e.target.value.slice(7),
                              }
                            : {
                                selectionMode: e.target.value as
                                  "AUTO" | "NO_COUPON",
                              },
                        )
                      }
                    >
                      <option value="AUTO">自动选择最优优惠</option>
                      <option value="NO_COUPON">不使用优惠券</option>
                      {coupons.data?.items
                        .filter(
                          (c) =>
                            c.riskHold === "NONE" &&
                            (c.status === "AVAILABLE" ||
                              (c.status === "RESERVED" &&
                                c.reservedOrderId === original.id)),
                        )
                        .map((c) => (
                          <option
                            key={c.couponGrantId}
                            value={`coupon:${c.couponGrantId}`}
                          >
                            {c.name} · {money(c.amountCents)}
                          </option>
                        ))}
                    </select>
                  </Field>
                )}
            </div>
          </Panel>
          <Panel title="联系方式" className="checkout-contact">
            <div className="checkout-contact-fields">
              <Field
                label="微信昵称 *"
                error={fields.nickname}
                hint="便于管理员核对付款"
              >
                <input
                  data-checkout-field="nickname"
                  value={name}
                  maxLength={40}
                  onChange={(e) => setName(e.target.value)}
                  autoComplete="nickname"
                />
              </Field>
              <Field
                label="手机号码 *"
                error={fields.phone}
                hint={method === "PICKUP" ? "订单处理时用于联系" : "配送时用于联系"}
              >
                <input
                  data-checkout-field="phone"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  inputMode="tel"
                  autoComplete="tel"
                />
              </Field>
            </div>
            <div className="checkout-order-note">
              <Field
                label="订单备注（选填）"
                error={fields.customerNote}
                hint="例如：请把两份资料分开整理。打印参数可在上一步修改。"
              >
                <textarea
                  data-checkout-field="customerNote"
                  value={customerNote}
                  maxLength={30}
                  rows={3}
                  onChange={(e) => setCustomerNote(e.target.value.slice(0, 30))}
                />
              </Field>
              <p className="order-note-count">{customerNote.length} / 30</p>
            </div>
          </Panel>
          {configReady && (fulfillment || method === "PICKUP") && (
            <Panel title="领取方式" className="checkout-fulfillment">
              <div className="checkout-fulfillment-methods">
                {availableMethods.map((option) => {
                  const { icon: Icon, label, description } = fulfillmentOptions[option];
                  if (availableMethods.length === 1) {
                    return <div className="checkout-method-single" key={option}>
                      <Icon size={20} aria-hidden="true" />{label}
                    </div>;
                  }
                  return <button
                    key={option}
                    type="button"
                    className="checkout-method-option"
                    aria-pressed={option === method}
                    disabled={quoteBusy || submitting}
                    onClick={() => {
                      if (option === method) return;
                      setPreferredMethod(option);
                      setConfirmedQuote("");
                      setQuoteError("");
                      if (quote && !busy) void refreshQuote(promotionIntent, false, option);
                    }}
                  >
                    <Icon size={18} aria-hidden="true" />
                    <span><strong>{label}</strong><small>{description}</small></span>
                    {option === method && <Check size={16} aria-hidden="true" />}
                  </button>;
                })}
              </div>
              {!hasMethod && <Notice type="warning">当前没有可用的领取方式。</Notice>}
              {hasMethod && !acceptingOrders && <Notice type="warning">当前已暂停接单。</Notice>}
            </Panel>
          )}
          {method === "PICKUP" && <PickupLocationPanel pickup={pickup} waitUntilReady />}
          {delivery && <Panel title="把资料送到哪里？">
            {hasCampusChoices && (
              <div
                data-checkout-field="campus"
                tabIndex={-1}
                className="campus-picker"
              >
                <div className="campus-picker-head">
                  <span>选择校区</span>
                </div>
                <div className="campus-choices">
                  {data.campuses.map((item) => {
                    const unavailable = !item.selectionEnabled;
                    return (
                      <button
                        type="button"
                        key={item.id}
                        className={[
                          "campus-choice",
                          item.id === campus ? "selected" : "",
                          unavailable ? "unavailable" : "",
                        ].join(" ")}
                        style={
                          { "--campus-color": item.themeColor } as CSSProperties
                        }
                        disabled={unavailable}
                        aria-pressed={item.id === campus}
                        aria-disabled={unavailable}
                        onClick={() => selectCampus(item)}
                      >
                        <span className="campus-dot" />
                        <span className="campus-name">{item.name}</span>
                        {unavailable ? (
                          <span className="campus-state">暂未开放</span>
                        ) : item.id === campus ? (
                          <Check size={16} />
                        ) : (
                          <ChevronRight size={15} />
                        )}
                      </button>
                    );
                  })}
                </div>
                {fields.campus && (
                  <p className="field-error">{fields.campus}</p>
                )}
              </div>
            )}
            <MotionFold open={!hasCampusChoices || !!activeCampus}>
              {(!hasCampusChoices || activeCampus) && (
                <div
                  key={activeCampus?.id || "legacy"}
                  className={hasCampusChoices ? "campus-map-content" : ""}
                >
                  <div
                    data-checkout-field="building"
                    tabIndex={-1}
                    className="map-search"
                  >
                    <Search size={17} aria-hidden="true" />
                    <SearchSuggestions
                      wrapperClassName="map-search-field"
                      aria-label="搜索宿舍楼或教学楼"
                      placeholder="搜索楼栋名称"
                      value={search}
                      onValueChange={setSearch}
                      options={campusBuildings.map((item) => ({
                        value: item.name,
                        key: item.id,
                      }))}
                      onPick={(item) => selectBuilding(item.key!)}
                    />
                  </div>
                  <CampusMap
                    buildings={campusBuildings}
                    value={building}
                    onChange={selectBuilding}
                    mapUrl={mapUrl}
                  />
                  <div className="building-choices">
                    {visibleBuildings.map((b) => (
                      <button
                        key={b.id}
                        className={b.id === building ? "selected" : ""}
                        onClick={() => selectBuilding(b.id)}
                      >
                        <MapPin size={15} />
                        {b.name}
                        {building === b.id && <Check size={14} />}
                      </button>
                    ))}
                  </div>
                  {activeCampus &&
                    !campusBuildings.some((item) => item.enabled) && (
                      <Notice>
                        该校区暂未配置可选点位，请切换其他校区或联系管理员。
                      </Notice>
                    )}
                  {fields.building && (
                    <p className="field-error">{fields.building}</p>
                  )}
                  <p className="form-hint">
                    送达楼栋公共区域，不需要填写楼层与门牌号。
                  </p>
                </div>
              )}
            </MotionFold>
          </Panel>}
          {delivery && <Panel title="选择预约配送时段">
            <div
              data-checkout-field="slot"
              tabIndex={-1}
              className="slot-choices"
            >
              {selectableSlots.map((s) => (
                <button
                  className={slot === s.id ? "selected" : ""}
                  aria-pressed={slot === s.id}
                  key={s.id}
                  onClick={() => {
                    setSlot(s.id);
                    setFields((current) => ({ ...current, slot: "" }));
                  }}
                >
                  <SlotCardDetails slot={s} original={s === retainedSlot} />
                  {slot === s.id && <CheckCircle2 size={18} />}
                </button>
              ))}
            </div>
            {revisionExpired ? (
              <Notice type="warning">原订单已超过付款期限。</Notice>
            ) : checkingOriginal ? (
              <TaskStatus label="正在核对原配送时段…" />
            ) : !selectableSlots.length ? (
              <Notice>
                {!activeCampus ? "请先选择校区以查看配送时段。"
                  : revisionSlot.error || resources.slots?.error ? "配送时段加载失败，请重试。"
                  : original && !retainedSlot ? "原时段已不可用，当前校区暂无其他时段。"
                  : "当前校区暂无可预约配送时段。"}
              </Notice>
            ) : (
              <>
                {fields.slot && <p className="field-error">{fields.slot}</p>}
                {!original && <p className="form-hint">确认收款后才会保留配送名额。</p>}
                <p className="form-hint">{unpaidDeadlineHint}</p>
              </>
            )}
            {original && !checkingOriginal && (revisionExpired || !selectableSlots.length || revisionSlot.error) && (
              <div className="revision-slot-actions">
                {!revisionExpired && (
                  <Button variant="secondary" onClick={refreshSlots} busy={revisionSlot.refreshing || resources.slots?.loading}>
                    <RefreshCw size={16} />刷新时段
                  </Button>
                )}
                <Link className="text-link" to={`/u/orders/${encodeURIComponent(original.id)}`}>返回原订单</Link>
              </div>
            )}
          </Panel>}
        </div>
        <aside className="checkout-summary">
          <Panel title="订单费用">
            {configReady && !hasMethod ? (
              <Notice>当前没有可报价的领取方式。</Notice>
            ) : !configReady ||
            busy ||
            (!contentCurrent && !error && !quoteError) ? (
              <Loading
                label={!configReady ? "正在读取打印服务配置…" : undefined}
              />
            ) : error ? (
              <Notice type="error">请先完成打印文件准备。</Notice>
            ) : contentCurrent && quote && quoteMatchesMethod ? (
              <>
                <PriceRows total={quote.totalCents} quote={quote} />
                {quote.discounts.map((discount) => (
                  <p className="form-hint" key={discount.kind}>
                    {discount.description} · 已减 <b>{money(discount.amountCents)}</b>
                  </p>
                ))}
                {priceChanged && (
                  <Notice type="warning">
                    价格已更新，请核对新报价并重新勾选确认金额。
                  </Notice>
                )}
                {!expired && (
                  <p className="form-hint">
                    报价有效期至{" "}
                    {new Date(quote.expiresAt).toLocaleTimeString("zh-CN", {
                      timeZone: "Asia/Shanghai",
                      hour12: false,
                    })}
                  </p>
                )}
                {expired && (
                  <Notice type="warning">
                    报价已过期，请重新报价并确认金额，PDF 检查记录会保留。
                  </Notice>
                )}
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={confirmedQuote === quote.id}
                    disabled={
                      !configReady || quoteBusy || expired || !!quoteError
                    }
                    onChange={(e) =>
                      setConfirmedQuote(e.target.checked ? quote.id : "")
                    }
                  />
                  <span>
                    我确认本次应付 <b>{money(quote.totalCents)}</b>
                  </span>
                </label>
              </>
            ) : quoteBusy ? null : (
              <Notice>尚无可用的完整报价，请重新获取。</Notice>
            )}
            {quoteBusy && <TaskStatus label={quoteMatchesMethod ? "正在重新核验身份与优惠…" : "正在更新领取方式与报价…"} />}
            {quoteError && (
              <div role="alert">
                <Notice type="error" reveal>
                  {quoteError}
                </Notice>
              </div>
            )}
            {hasMethod && !busy && (quoteError || expired || !quote) && (
              <Button
                variant="secondary"
                onClick={() => void refreshQuote(promotionIntent)}
                disabled={!configReady || quoteBusy || submitting}
              >
                重新获取报价
              </Button>
            )}
            {method === "PICKUP" && <p className="form-hint">{revisionExpired ? "原订单已超过付款期限。" : unpaidDeadlineHint}</p>}
            {submissionIssue && (
              <Notice type="warning">
                {submissionIssue} <Link to="/u/orders">查看订单</Link>
              </Notice>
            )}
            <Button
              busy={submitting}
              busyLabel="正在提交…"
              className="full"
              onClick={submit}
              disabled={
                submitting ||
                !!submissionIssue ||
                busy ||
                !contentCurrent ||
                !!error ||
                quoteBusy ||
                !!quoteError ||
                !quote ||
                expired ||
                confirmedQuote !== quote.id ||
                !allArtifactsAcknowledged(artifacts, acks) ||
                !artifacts.length ||
                !quoteMatchesMethod ||
                !acceptingOrders ||
                revisionExpired ||
                (delivery && !selectableSlots.length)
              }
            >
              {original ? "确认并保存修改" : "确认并提交订单"}
              <ArrowRight size={17} />
            </Button>
            <p className="privacy-caption">
              <ShieldCheck size={13} />
              文件与联系信息仅用于本次服务
            </p>
          </Panel>
        </aside>
      </div>
      {loginOpen && (
        <Modal title="登录 / 注册" onClose={() => setLoginOpen(false)}>
          <CustomerAuthForm
            mode="login"
            embedded
            onSuccess={() => setLoginOpen(false)}
          />
        </Modal>
      )}
      {contentCurrent && preview && (
        <Modal
          title={`${previewIntent === "CONFIRM" ? "确认最终打印格式" : "最终打印 PDF"} · ${draft.find((f) => f.id === preview.fileId)?.name || "打印文件"}`}
          wide
          onClose={() => setPreview(null)}
        >
          <DocPreview
            key={`${preview.id}:${preview.sha256}`}
            file={draft.find((f) => f.id === preview.fileId)!}
            pdfUrl={preview.url}
            onReadyChange={setPreviewReady}
          />
          <Notice>
            此 PDF 为当前确认版本。打印设置变更后需要重新生成并确认。
          </Notice>
          {previewIntent === "CONFIRM" && (
            <Button
              className="final-preview-confirm"
              disabled={
                !canAcknowledgeArtifact(preview, artifacts, previewReady)
              }
              onClick={() => {
                if (
                  !contentCurrent ||
                  !canAcknowledgeArtifact(preview, artifacts, previewReady)
                )
                  return;
                setAcks((s) =>
                  s.includes(preview.id) ? s : [...s, preview.id],
                );
                setPreview(null);
              }}
            >
              <Check size={16} />
              我已确认最终打印格式
            </Button>
          )}
        </Modal>
      )}
    </main>
  );
}
