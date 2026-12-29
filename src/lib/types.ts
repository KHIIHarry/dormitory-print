import type { Quote, VolumePolicy } from "../growth/types";
import type { Artifact } from "./artifacts";
import type { components } from "./api-schema";
export type Role = components["schemas"]["Role"];
export type OrderStatus = components["schemas"]["OrderStatus"];
export type Segment = {
  id: string;
  range: string;
  colorMode: "BW" | "COLOR";
  sides: "SINGLE" | "DUPLEX";
  flip: "NONE" | "LONG_EDGE" | "SHORT_EDGE";
  copies: number;
};
export type PrintFile = {
  id: string;
  assetId: string;
  name: string;
  size: number;
  pages: number;
  kind: "DOCUMENT" | "PHOTO";
  imagePrintMedium?: "PENDING" | "A4" | "PHOTO";
  imagePrintVersion?: number;
  imageSource?: { file: File; url?: string; assetId: string };
  status: "UPLOADING" | "PROCESSING" | "READY" | "FAILED";
  error?: string;
  progress?: number;
  uploadPhase?:
    | "QUEUED"
    | "READING"
    | "TRANSFERRING"
    | "AWAITING_RESPONSE"
    | "PROCESSING"
    | "READY"
    | "FAILED";
  uploadVersion?: number;
  uploadRequestKey?: string;
  a4UploadAttempt?: { key: string; file?: File };
  url?: string;
  localFile?: File;
  segments: Segment[];
  excludedPages: number[];
  bindingType: "NONE" | "CORNER" | "SIDE" | "PAPERCLIP";
  paperclipCount?: number | null;
  photo: {
    fit: "COVER" | "CONTAIN";
    rotationDegrees: 0 | 90 | 180 | 270;
    orientation: "PORTRAIT" | "LANDSCAPE";
    copies: number;
    zoom: number;
    sourceWidth?: number;
    sourceHeight?: number;
    x: number;
    y: number;
  };
  printStatus: string;
  bindingStatus: string;
  finalArtifacts?: Artifact[];
  taskResults?: Record<string, string>;
  attemptIds?: Record<string, string>;
  artifactId?: string;
  sha256?: string;
  pdfUrl?: string;
};
export type Position = {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  capturedAt: string;
  coordinateSystem: "WGS84";
};
export type Proof = {
  photoUrl?: string;
  photoUrls?: string[];
  photoAssetIds?: string[];
  photoAssetId?: string | null;
  skipPhotoReason?: string;
  position?: Position;
  skipLocationReason?: string;
  placementNote: string;
  deliveredAt: string;
};
export type AdminOrderPickup = {
  pickupCode: string;
  placedWithAccount: boolean;
  customerDetailId: string | null;
};
export type FulfillmentMethod = "DELIVERY" | "PICKUP";
export type PickupLocation = {
  locationId: string | null;
  address: string;
  hours: string;
  photoAssetId: string | null;
  photoUrl: string;
};
export type FulfillmentSettings = {
  acceptingOrders: boolean;
  deliveryEnabled: boolean;
  pickupEnabled: boolean;
  pickupAvailable: boolean;
  pickup: PickupLocation;
};
export type OrderEmail = import("./api-schema").components["schemas"]["OrderEmailView"];
export type Order = {
  emails?: OrderEmail[];
  accountOwned?: boolean;
  identificationProgress?: { enabled: boolean; completed: number; total: number; status: string } | null;
  adminPickup?: AdminOrderPickup | null;
  customerSummary?: {accountId: string; email: string; displayName: string; createdAt: string; verified: boolean} | null;
  unmatchedReceipts?: import("../v1/admin-api").ReceiptView[];
  deliveryNotices?: {
    id: string;
    kind?: string;
    version: number;
    changeId: string | null;
    status: string;
    attempts: number;
    lastError?: string | null;
    emailJobId?: string | null;
    createdAt: string;
    updatedAt: string;
  }[];
  currentQuoteId?: string;
  quote?: Quote;
  checkoutAccountId?: string | null;
  ownerAccountId?: string;
  ownerPrincipalId?: string;
  checkoutAuthKind?: "ANONYMOUS" | "REGISTERED" | "ORDER_ACCESS";
  settlement?: {
    settlementKind: import("./api-schema").components["schemas"]["ConfirmPayment"]["settlementKind"];
    cashReceivedCents: number;
    discountCents: number;
    confirmedAt: string;
    confirmedBy: string;
    payableCents?: number | null;
    paymentDifferenceCents?: number | null;
    paymentDifferenceAccepted?: boolean;
    note?: string;
  };
  blockers?: { code: string; message: string }[];
  id: string;
  pickupCode: string;
  version: number;
  contentRevision: number;
  status: OrderStatus;
  fulfillmentMethod?: FulfillmentMethod;
  pickupSnapshot?: PickupLocation | null;
  actualStartedAt?: string | null;
  refundLocked?: boolean;
  nickname: string;
  phone: string;
  locationId: string;
  locationName?: string;
  locationSnapshot?: {
    id: string;
    name: string;
    mapVersion?: number | null;
    campusId?: string | null;
    campusName?: string | null;
  } | null;
  slotId: string;
  closeAt?: string | null;
  createdAt: string;
  totalCents: number;
  files: PrintFile[];
  packingStatus: string;
  addressReview: boolean;
  note: string;
  customerNote?: string;
  priority: boolean;
  batchId?: string;
  proof?: Proof;
  deliveryAssignmentId?: string | null;
  assignment?: {
    id: string;
    orderId: string;
    batchId: string;
    status: string;
    version: number;
    addressReview?: boolean;
    locationChangedAt?: string | null;
    deliveredAt?: string | null;
  } | null;
  locationExceptionApproval?: {
    id: string;
    status: "APPROVED";
    assignmentId: string;
    assignmentVersion: number;
    reason: string;
    failureCode?: string;
    approvedAt?: string;
  } | null;
  history: { title: string; time: string; description: string }[];
  accessKind?: "OWNER" | "GUEST_OWNER" | "ORDER_GRANT";
  allowedActions: string[];
};
export type Building = {
  id: string;
  name: string;
  type: string;
  x: number;
  y: number;
  enabled: boolean;
  campusId?: string | null;
};
export type Campus = {
  id: string;
  name: string;
  themeColor: string;
  selectionEnabled: boolean;
  sortOrder: number;
  mapVersion: number;
  mapAssetId?: string | null;
  mapUrl?: string;
  publishedAt?: string | null;
  items: Building[];
};
export type AdminCampus = Omit<Campus, "items"> & {
  version: number;
  hotspots: Building[];
};
export type Slot = {
  id: string;
  campusId?: string | null;
  campusName?: string | null;
  date: string;
  weekday: string;
  name: string;
  start: string;
  end: string;
  startsAt?: string;
  endsAt?: string;
  enabled: boolean;
  autoPublish?: boolean;
  capacity: number;
  openAt?: string | null;
  cutoffAt?: string | null;
  sealedAt?: string | null;
  sealReason?: string;
  acceptanceStatus?: string;
  selectable?: boolean;
  lateRescheduleSelectable?: boolean;
  adminRescheduleSelectable?: boolean;
  occupied?: number;
  remaining?: number;
  batchCount?: number;
  batchWindow?:
    | import("./api-schema").components["schemas"]["SlotBatchWindow"]
    | null;
  rescheduleWindow?:
    | import("./api-schema").components["schemas"]["SlotRescheduleWindow"]
    | null;
  pendingApplicationCount?: number;
  editConstraints?: import("./api-schema").components["schemas"]["SlotEditConstraints"];
  blockers?: { code: string; message: string }[];
  version?: number;
};
export type Batch = {
  id: string;
  campusId?: string | null;
  campusName?: string | null;
  source?: string;
  isRegular?: boolean;
  name: string;
  date: string;
  time: string;
  startsAt?: string;
  endsAt?: string;
  slotId?: string | null;
  courierId: string;
  status: string;
  orderIds: string[];
  deliveredCount?: number;
  completedAt?: string | null;
  updatedAt?: string;
  hasPriorityOrders?: boolean;
  allowedActions?: string[];
  publishedAutomatically?: boolean;
  publicationWithdrawnAt?: string | null;
  autoPublishBlockedReason?: string | null;
  reason?: string;
  version: number;
};
export type Staff = {
  accountEmail?: string | null;
  capabilities?: string[];
  isSuperAdmin?: boolean;
  discountLevel?: number | null;
  version?: number;
  emailMasked?: string;
  email?: string;
  emailVerified?: boolean;
  status?: "PENDING_SETUP" | "ACTIVE" | "DISABLED";
  mustChangePassword?: boolean;
  lastLoginAt?: string;
  allowedActions?: string[];
  id: string;
  name: string;
  username: string;
  phone: string;
  role: "ADMIN" | "COURIER";
  enabled: boolean;
};
export type ExceptionItem = {
  id: string;
  orderId: string;
  type: string;
  reason: string;
  status: string;
  time: string;
};
export type TrashItem = {
  batchSnapshot?: Batch;
  id: string;
  name: string;
  type: string;
  deletedAt: string;
  reason: string;
  by: string;
};
export type AuditItem = {
  id: string;
  action: string;
  target: string;
  by: string;
  time: string;
  reason: string;
};
export type Config = {
  serviceState?: "PREPARING" | "OPEN" | "PAUSED" | "NO_SLOTS" | null;
  nextDeliveryOpenAt?: string | null;
  serviceName?: string;
  displayName?: string;
  guide?: string;
  photoEnabled?: boolean;
  photoCalibrated?: boolean;
  features?: {
    customerEmailAuthAvailable: boolean;
    guestCheckoutEnabled: boolean;
    promotionsEnabled: boolean;
  };
  volumeDiscounts?: VolumePolicy;
  serviceEnabled: boolean;
  fulfillment?: FulfillmentSettings;
  announcement: string;
  orderWebsiteUrl?: string;
  officialWebsiteUrl?: string;
  prices: {
    bwSingle: number | null;
    bwDuplex: number | null;
    colorSingle: number | null;
    colorDuplex: number | null;
    photo: number | null;
    corner: number | null;
    side: number | null;
    paperclip: number | null;
    delivery: number | null;
  };
  wechat: string;
  phone: string;
  qrUrl: string;
  photoWidthMm: number;
  photoHeightMm: number;
  margins: { top: number; bottom: number; left: number; right: number };
  a4Margins: { top: number; bottom: number; left: number; right: number };
  maxFiles: number;
  maxMb: number;
  bindingApproved: boolean;
  defaultFlip?: "LONG_EDGE" | "SHORT_EDGE";
  mapUrl?: string;
  locationMaxAgeSeconds?: number;
  locationMaxAccuracyMeters?: number;
};
export type DataState = {
  orders: Order[];
  batches: Batch[];
  buildings: Building[];
  campuses: Campus[];
  slots: Slot[];
  staff: Staff[];
  exceptions: ExceptionItem[];
  trash: TrashItem[];
  audit: AuditItem[];
  config: Config;
};
