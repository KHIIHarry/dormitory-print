import { Clock, MapPin } from "lucide-react";
import { CampusMap } from "../components/campus-map";
import { Notice, Panel } from "../components/ui";
import { useStore } from "../lib/store";
import type { PickupLocation } from "../lib/types";
import "./checkout.css";

export function PickupLocationPanel({
  pickup,
  waitUntilReady = false,
  showInstructions = true,
}: {
  pickup?: PickupLocation | null;
  waitUntilReady?: boolean;
  showInstructions?: boolean;
}) {
  const { data } = useStore();
  const point = data.buildings.find(
    (building) => building.id === pickup?.locationId && building.enabled,
  );
  const campus = data.campuses.find((item) => item.id === point?.campusId);
  const mapUrl = campus?.mapUrl || data.config.mapUrl;
  return (
    <Panel title="自取地点" className="pickup-location">
      {pickup?.address ? (
        <>
          <div className="pickup-location-row">
            <MapPin size={18} aria-hidden="true" />
            <div>
              <strong>{pickup.address}</strong>
              {campus && <small>{campus.name}</small>}
            </div>
          </div>
          {pickup.hours && (
            <div className="pickup-location-row">
              <Clock size={18} aria-hidden="true" />
              <div>
                <small>领取时间</small>
                <span>{pickup.hours}</span>
              </div>
            </div>
          )}
        </>
      ) : (
        <Notice>请联系管理员了解自取地点。</Notice>
      )}
      {showInstructions && (
        <>
          {waitUntilReady && (
            <p className="pickup-location-instructions">
              请在订单显示「待自取」后前往。
            </p>
          )}
          <p className="pickup-location-instructions">
            到达自取点后，请自行核对资料袋上的提取码，确认无误后取走。
          </p>
        </>
      )}
      {point && mapUrl && (
        <CampusMap
          key={point.id}
          buildings={[point]}
          value={point.id}
          mapUrl={mapUrl}
          readOnly
          label="自取点校园示意图"
        />
      )}
      {pickup?.photoUrl && (
        <img
          className="pickup-location-photo"
          src={pickup.photoUrl}
          alt="自取地点现场照片"
          loading="lazy"
        />
      )}
    </Panel>
  );
}
