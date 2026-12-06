"""Human-shareable invite codes that stay inside the URL-safe alphanumeric set."""
from __future__ import annotations

import secrets
import string

INVITE_CODE_ALPHABET = string.ascii_letters + string.digits
INVITE_CODE_LENGTH = 16


def generate_invite_code() -> str:
    """Return a fresh invite code whose first character is always a letter or digit."""
    return "".join(
        secrets.choice(INVITE_CODE_ALPHABET) for _ in range(INVITE_CODE_LENGTH)
    )
