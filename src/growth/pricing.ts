import type {Coupon,PriceLine,PromotionIntent,Quote,VolumeCandidate,VolumePolicy} from './types';
import {PRICE_LINE_UNITS} from '../lib/service-prices';
export function parsePayRate(text:string){if(!/^(?:\d|10)(?:\.\d{1,3})?$/.test(text.trim()))throw new Error('折数应为 0–10，最多三位小数');const [whole,fraction='']=text.trim().split('.');const value=Number(whole)*1000+Number(fraction.padEnd(3,'0'));if(value>10000)throw new Error('折数不能大于10');return value}
export function validateVolumePolicy(policy:VolumePolicy){const errors:string[]=[];const sorted=[...policy.tiers].sort((a,b)=>a.minSheets-b.minSheets);const seen=new Set<number>();sorted.forEach((tier,i)=>{if(!Number.isSafeInteger(tier.minSheets)||tier.minSheets<1)errors.push('张数门槛必须为正整数');if(seen.has(tier.minSheets))errors.push('张数门槛不可重复');seen.add(tier.minSheets);if(!Number.isInteger(tier.payRateBps)||tier.payRateBps<0||tier.payRateBps>10000)errors.push('应付比例必须为0–10000的整数');if(i&&tier.payRateBps>sorted[i-1].payRateBps)errors.push('更高门槛不能设置更差折扣')});return errors}
export function selectVolume(a4Sheets:number,a4SubtotalCents:number,policy:VolumePolicy):VolumeCandidate|null{if(!policy.enabled||(policy.effectiveAt&&Date.parse(policy.effectiveAt)>Date.now()))return null;const hits=policy.tiers.filter(t=>a4Sheets>=t.minSheets).map(t=>({policyId:policy.id,policyVersion:policy.version,tierId:t.id,minSheets:t.minSheets,a4Sheets,a4SubtotalCents,payRateBps:t.payRateBps,discountCents:a4SubtotalCents-Number((BigInt(a4SubtotalCents)*BigInt(t.payRateBps)+5000n)/10000n)}));return hits.sort((a,b)=>b.discountCents-a.discountCents||b.minSheets-a.minSheets||a.tierId.localeCompare(b.tierId))[0]||null}
export function buildQuote(lines:PriceLine[],policy:VolumePolicy,coupons:Coupon[],intent:PromotionIntent={},accountId:string|null=null,reservedOrderId?:string,deliveryFeeCents:number|null=0,fulfillmentMethod:Quote['fulfillmentMethod']='DELIVERY'):Quote{if(fulfillmentMethod==='PICKUP')deliveryFeeCents=0;if(deliveryFeeCents===null)throw new Error('配送费尚未配置');if(!Number.isSafeInteger(deliveryFeeCents)||deliveryFeeCents<0)throw new Error('配送费必须是非负整数分');const subtotalCents=lines.reduce((s,l)=>s+l.amountCents,0);const a4=lines.filter(l=>l.service==='A4');const volume=selectVolume(a4.reduce((s,l)=>s+l.quantity,0),a4.reduce((s,l)=>s+l.amountCents,0),policy);const mode=intent.selectionMode||(intent.couponGrantId===null?'NO_COUPON':intent.couponGrantId?'SPECIFIC_COUPON':'AUTO');const candidates=accountId&&mode!=='NO_COUPON'?coupons.filter(c=>(c.status==='AVAILABLE'||c.status==='RESERVED'&&!!reservedOrderId&&c.reservedOrderId===reservedOrderId)&&c.riskHold==='NONE'&&(!c.validUntil||Date.parse(c.validUntil)>Date.now()||c.status==='RESERVED')&&(mode!=='SPECIFIC_COUPON'||c.couponGrantId===intent.couponGrantId)).map(c=>{const eligible=lines.filter(l=>c.service==='ALL'||l.service===c.service);const sum=eligible.reduce((s,l)=>s+l.amountCents,0);return {coupon:c,eligible,discount:sum>=c.minSpendCents?Math.min(c.amountCents,sum):0}}).sort((a,b)=>b.discount-a.discount||(a.coupon.validUntil||'9999').localeCompare(b.coupon.validUntil||'9999')||a.coupon.couponGrantId.localeCompare(b.coupon.couponGrantId)):[];
 const best=candidates[0];const useVolume=(volume?.discountCents||0)>0&&(volume!.discountCents>=(best?.discount||0));const useCoupon=!useVolume&&(best?.discount||0)>0;const discountCents=useVolume?volume!.discountCents:useCoupon?best.discount:0;const eligible=useVolume?a4:useCoupon?best.eligible:[];const eligibleSum=eligible.reduce((s,l)=>s+l.amountCents,0);let remaining=discountCents;const allocations=eligible.map(l=>{const n=eligibleSum?Number(BigInt(discountCents)*BigInt(l.amountCents)/BigInt(eligibleSum)):0;remaining-=n;return {lineKey:l.key,relatedId:l.relatedId,amountCents:n}}).sort((a,b)=>a.lineKey.localeCompare(b.lineKey));for(let i=0;remaining>0;i++,remaining--)allocations[i%allocations.length].amountCents++;
 return {id:crypto.randomUUID(),priceVersion:1,expiresAt:new Date(Date.now()+15*60000).toISOString(),lines,subtotalCents,discountCents,fulfillmentMethod,totalCents:subtotalCents-discountCents+deliveryFeeCents,deliveryFeeCents,checkoutAccountId:accountId,selectedEligibleSubtotalCents:eligibleSum,promotionRuleVersion:`volume-${policy.version}`,selectionMode:mode,selectedPromotionType:useVolume?'VOLUME_TIER':useCoupon?'COUPON':'NONE',volumeDiscountCandidate:volume,discounts:useVolume?[{kind:'VOLUME_TIER',policyId:policy.id,policyVersion:policy.version,tierId:volume!.tierId,a4Sheets:volume!.a4Sheets,payRateBps:volume!.payRateBps,amountCents:discountCents,description:`满 ${volume!.minSheets} 张享 ${volume!.payRateBps/1000} 折`}]:useCoupon?[{kind:'COUPON',couponGrantId:best.coupon.couponGrantId,campaignId:best.coupon.campaignId,amountCents:discountCents,description:best.coupon.name}]:[],discountAllocations:allocations};
}
export function assertQuote(quote:Quote):Quote{
 const incompatible=()=>{throw new Error('CLIENT_UPGRADE_REQUIRED：报价能力不兼容，请升级客户端')};
 const invalid=()=>{throw new Error('报价快照不一致，请重新获取')};
 if(!quote||!quote.id||!quote.promotionRuleVersion||!Number.isFinite(Date.parse(quote.expiresAt))||!Array.isArray(quote.lines)||!Array.isArray(quote.discounts)||!Array.isArray(quote.discountAllocations)||!['AUTO','NO_COUPON','SPECIFIC_COUPON'].includes(quote.selectionMode)||!['NONE','COUPON','VOLUME_TIER','STAFF_GRADE'].includes(quote.selectedPromotionType))incompatible();
 const integer=(n:number)=>Number.isSafeInteger(n)&&n>=0;
 if(![quote.priceVersion,quote.subtotalCents,quote.discountCents,quote.totalCents,quote.deliveryFeeCents,quote.selectedEligibleSubtotalCents].every(integer))invalid();
 const lineMap=new Map<string,PriceLine>();for(const line of quote.lines){if(!line.key||lineMap.has(line.key)||!['A4','PHOTO','BINDING'].includes(line.service)||!Object.hasOwn(PRICE_LINE_UNITS,line.unit)||![line.quantity,line.unitPriceCents,line.amountCents].every(integer)||line.amountCents!==line.quantity*line.unitPriceCents)invalid();lineMap.set(line.key,line)}
 if(quote.subtotalCents!==quote.lines.reduce((s,l)=>s+l.amountCents,0)||quote.totalCents!==quote.subtotalCents-quote.discountCents+quote.deliveryFeeCents||quote.discountCents>quote.selectedEligibleSubtotalCents||quote.selectedEligibleSubtotalCents>quote.subtotalCents||quote.discounts.length>1)invalid();
 const discount=quote.discounts[0];if(quote.selectedPromotionType==='NONE'?(!!discount||quote.discountCents!==0):(!discount||discount.kind!==quote.selectedPromotionType||discount.amountCents!==quote.discountCents||quote.discountCents===0))invalid();
 if(discount?.kind==='COUPON'&&(!quote.checkoutAccountId||!discount.couponGrantId||!discount.campaignId||quote.selectionMode==='NO_COUPON'))invalid();
 if(discount?.kind==='VOLUME_TIER'&&(!discount.policyId||!discount.tierId||!integer(discount.policyVersion)||!integer(discount.a4Sheets)||!integer(discount.payRateBps)||discount.payRateBps>10000))invalid();
 if(discount?.kind==='STAFF_GRADE'){
  const candidate=quote.staffDiscountCandidate;
  if(!quote.checkoutAccountId||!discount.staffId||!discount.policyId||!integer(discount.policyVersion)||!integer(discount.reductionBps)||!integer(discount.payRateBps)||discount.reductionBps+discount.payRateBps!==10000||discount.reductionBps>10000||discount.payRateBps>10000||quote.selectedEligibleSubtotalCents!==quote.subtotalCents)invalid();
  if(discount.source==='SUPER_ADMIN'?(discount.discountLevel!==null||discount.reductionBps!==10000):(discount.source!=='STAFF_GRADE'||!Number.isInteger(discount.discountLevel)||discount.discountLevel!<1||discount.discountLevel!>6))invalid();
  const expectedDiscount=quote.subtotalCents-Number((BigInt(quote.subtotalCents)*BigInt(discount.payRateBps)+5000n)/10000n);
  if(discount.amountCents!==expectedDiscount||!candidate||candidate.staffId!==discount.staffId||candidate.source!==discount.source||candidate.discountLevel!==discount.discountLevel||candidate.reductionBps!==discount.reductionBps||candidate.payRateBps!==discount.payRateBps||candidate.policyId!==discount.policyId||candidate.policyVersion!==discount.policyVersion||candidate.discountCents!==discount.amountCents||!Number.isFinite(Date.parse(candidate.computedAt)))invalid();
 }
 const seen=new Set<string>();for(const allocation of quote.discountAllocations){const line=lineMap.get(allocation.lineKey);if(!line||seen.has(allocation.lineKey)||allocation.relatedId!==line.relatedId||!integer(allocation.amountCents)||allocation.amountCents>line.amountCents||discount?.kind==='VOLUME_TIER'&&line.service!=='A4')invalid();seen.add(allocation.lineKey)}
 if(quote.discountAllocations.reduce((s,l)=>s+l.amountCents,0)!==quote.discountCents)invalid();
 return quote;
}
export function eligibleReferral(order:{status:string;checkoutAccountId:string|null;settlementKind:string;cashReceivedCents:number}){return ['DELIVERED','PICKED_UP'].includes(order.status)&&!!order.checkoutAccountId&&order.settlementKind==='CASH_MANUAL'&&order.cashReceivedCents>0}
export function settlementInput(totalCents: number, received: string, zeroConfirmed: boolean, paymentDifferenceAccepted = false) {
  if (!received.trim()) throw new Error('请明确填写实际收到金额');
  if (!/^\d+(\.\d{1,2})?$/.test(received)) throw new Error('请输入有效金额，最多两位小数');
  const [whole, fraction = ''] = received.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > 2147483647) throw new Error('实际收款金额超出允许范围');
  if (totalCents === 0) {
    if (cents !== 0) throw new Error('零元订单的实际收款必须为0');
    if (!zeroConfirmed) throw new Error('请明确确认零元结算');
  }
  const waived = totalCents > 0 && cents === 0;
  const difference = cents !== totalCents;
  if (difference && !paymentDifferenceAccepted)
    throw new Error(waived ? '请勾选确认免单并结算' : '请勾选接受本次收款差额并完成结算');
  return {
    receivedCents: cents,
    settlementKind: totalCents === 0 ? 'ZERO_PAYABLE' as const : waived ? 'WAIVED_MANUAL' as const : 'CASH_MANUAL' as const,
    ...(difference ? { paymentDifferenceAccepted: true } : {}),
  };
}

/** A recorded cash receipt must be matched explicitly instead of recording the cash twice. */
export function settlementWithReceipt(
  totalCents: number,
  received: string,
  zeroConfirmed: boolean,
  receipts: { id: string; amountCents: number; refundedCents?: number; refundableCents?: number; status: string }[],
  receiptId: string,
  cashAlreadyRecorded = false,
  paymentDifferenceAccepted = false,
) {
  const settlement = settlementInput(totalCents, received, zeroConfirmed, paymentDifferenceAccepted);
  if (settlement.settlementKind === 'WAIVED_MANUAL' && (receipts.length || receiptId || cashAlreadyRecorded))
    throw new Error('请先处理待核对实收，再确认免单');
  if (!receipts.length && !receiptId) {
    if (cashAlreadyRecorded) throw new Error("款项已登记，请刷新订单取得待核对实收记录后复用结算");
    return settlement;
  }
  if (!receiptId) throw new Error("请选择要复用的待核对实收记录，请勿重复登记款项");
  const receipt = receipts.find((item) => item.id === receiptId && item.status === "UNMATCHED");
  if (!receipt) throw new Error("待核对实收记录已变化，请刷新后重新选择");
  const net = receipt.refundableCents ?? receipt.amountCents - (receipt.refundedCents || 0);
  if (!Number.isSafeInteger(net) || net !== settlement.receivedCents)
    throw new Error("待核对实收净额与本次填写的实收不一致，请先核对退款和实收");
  return { ...settlement, receiptId };
}
