"""Ordered delivery proof photos with support for historical single-photo proofs."""
from sqlalchemy import or_, select

from .models import DeliveryProof, DeliveryProofPhoto


def proof_photo_ids(db, proof: DeliveryProof) -> list[str]:
    if not proof.photo_asset_id:
        return []
    additional = db.scalars(
        select(DeliveryProofPhoto.asset_id)
        .where(DeliveryProofPhoto.proof_id == proof.id)
        .order_by(DeliveryProofPhoto.position)
    )
    return [proof.photo_asset_id, *additional]


def proof_uses_photo(asset_id: str):
    return or_(
        DeliveryProof.photo_asset_id == asset_id,
        DeliveryProof.id.in_(
            select(DeliveryProofPhoto.proof_id).where(DeliveryProofPhoto.asset_id == asset_id)
        ),
    )
