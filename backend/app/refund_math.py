"""Integer-cent allocation shared by refunds, reporting and referral qualification."""
from typing import NamedTuple


class NetUnits(NamedTuple):
    unit_cents: int
    extra_cent_units: int

    def amount(self, count: int) -> int:
        return self.unit_cents * count + min(count, self.extra_cent_units)


def remaining_units(net_cents: int, quantity: int, consumed: int) -> NetUnits:
    """Assign the remainder to the first units exactly once across successive refunds."""
    unit, remainder = divmod(net_cents, quantity)
    return NetUnits(unit, max(0, remainder - consumed))
