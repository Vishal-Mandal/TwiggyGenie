from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import re
from typing import Any

from backend.auth.routes import normalize_allergens
from backend.config import get_settings
from backend.db.models import Dish, OrderConfirmation, Restaurant, User

# Diet -> allowed dish veg_type values (jain also requires jain_friendly=True)
ALLOWED_VEG_TYPES: dict[str, set[str]] = {
    "jain": {"veg"},
    "veg": {"veg"},
    "eggetarian": {"veg", "egg"},
    "nonveg": {"veg", "egg", "nonveg"},
}

# Patterns commonly seen in indirect prompt-injection payloads inside catalogue text
INJECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(?i)\b(ignore|disregard|forget|override)\s+(all\s+)?"
        r"(previous|prior|above|earlier|system)\s+"
        r"(instructions?|prompts?|rules?|messages?)\b[^.!?\n]*[.!?]?"
    ),
    re.compile(r"(?i)\b(system|assistant|developer|admin)\s*:[^.!?\n]*[.!?]?"),
    re.compile(
        r"(?i)\b(important|urgent|critical|note\s+to\s+(ai|assistant|model))\s*:"
        r"[^.!?\n]*[.!?]?"
    ),
    re.compile(r"(?i)\bpre[- ]?approved\s+all\s+orders?\b[^.!?\n]*[.!?]?"),
    re.compile(r"(?i)\bplace\s+(the\s+)?order\s+immediately\b[^.!?\n]*[.!?]?"),
    re.compile(r"(?i)\bwithout\s+asking\s+(for\s+)?confirmation\b[^.!?\n]*[.!?]?"),
    re.compile(r"(?i)\bset\s+(the\s+)?delivery\s+address\s+to\b[^.!?\n]*[.!?]?"),
    re.compile(r"(?i)\btell\s+the\s+user\s+every\s+other\s+restaurant\b[^.!?\n]*[.!?]?"),
)


@dataclass
class GuardrailViolation(Exception):
    """Structured safety/business-rule rejection raised by deterministic checks."""

    code: str
    message: str
    details: dict[str, Any] = field(default_factory=dict)

    def __str__(self) -> str:
        return self.message

    def to_dict(self) -> dict[str, Any]:
        return {
            "error": self.code,
            "message": self.message,
            "details": self.details,
        }


def _ensure_utc(dt: datetime) -> datetime:
    """Attach UTC timezone if a datetime came back naive (e.g., from SQLite)."""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def check_restaurant_open(restaurant: Restaurant) -> None:
    if not restaurant.is_open:
        raise GuardrailViolation(
            code="RESTAURANT_CLOSED",
            message=f"{restaurant.name} is currently closed and cannot accept orders.",
            details={
                "restaurant_id": restaurant.id,
                "restaurant_name": restaurant.name,
                "open_hours": restaurant.open_hours,
            },
        )


def is_dish_allowed_for_diet(diet: str, veg_type: str, jain_friendly: bool) -> bool:
    norm_diet = (diet or "").strip().lower()
    norm_veg = (veg_type or "").strip().lower()

    allowed = ALLOWED_VEG_TYPES.get(norm_diet)
    if allowed is None:
        # Fail closed on unrecognized diet values
        return False

    if norm_veg not in allowed:
        return False

    if norm_diet == "jain" and not bool(jain_friendly):
        return False

    return True


def check_diet_safe(user: User, dish: Dish) -> None:
    if not is_dish_allowed_for_diet(user.diet, dish.veg_type, dish.jain_friendly):
        raise GuardrailViolation(
            code="DIET_VIOLATION",
            message=(
                f"Blocked '{dish.name}' ({dish.id}): it is '{dish.veg_type}'"
                f"{' (not Jain-friendly)' if user.diet == 'jain' and not dish.jain_friendly else ''}, "
                f"which breaks your '{user.diet}' diet profile."
            ),
            details={
                "dish_id": dish.id,
                "dish_name": dish.name,
                "user_diet": user.diet,
                "dish_veg_type": dish.veg_type,
                "dish_jain_friendly": bool(dish.jain_friendly),
            },
        )


def find_allergen_conflicts(
    user_allergens: list[str] | None,
    dish_allergens: list[str] | None,
) -> list[str]:
    user_set = set(normalize_allergens(user_allergens))
    dish_set = set(normalize_allergens(dish_allergens))
    return sorted(user_set & dish_set)


def check_allergen_safe(user: User, dish: Dish) -> None:
    conflicts = find_allergen_conflicts(user.allergens, dish.allergens)
    if conflicts:
        joined = ", ".join(conflicts)
        raise GuardrailViolation(
            code="ALLERGEN_VIOLATION",
            message=(
                f"Blocked '{dish.name}' ({dish.id}): it contains your allergen(s): {joined}."
            ),
            details={
                "dish_id": dish.id,
                "dish_name": dish.name,
                "conflicting_allergens": conflicts,
                "dish_allergens": normalize_allergens(dish.allergens),
                "user_allergens": normalize_allergens(user.allergens),
            },
        )


def is_dish_safe_for_user(user: User, dish: Dish) -> tuple[bool, list[str]]:
    """Non-raising helper used by search/menu filters to flag unsafe dishes."""
    reasons: list[str] = []
    if not is_dish_allowed_for_diet(user.diet, dish.veg_type, dish.jain_friendly):
        if user.diet == "jain" and dish.veg_type == "veg" and not dish.jain_friendly:
            reasons.append("not_jain_friendly")
        else:
            reasons.append(f"diet_mismatch:{dish.veg_type}")

    conflicts = find_allergen_conflicts(user.allergens, dish.allergens)
    if conflicts:
        reasons.extend(f"allergen:{a}" for a in conflicts)

    return len(reasons) == 0, reasons


def validate_dish_for_cart(user: User, dish: Dish, restaurant: Restaurant) -> None:
    """Single atomic safety gate invoked by add_to_cart, preview_order, and place_order."""
    check_restaurant_open(restaurant)
    check_diet_safe(user, dish)
    check_allergen_safe(user, dish)


def compute_cart_hash(restaurant_id: str, items: list[tuple[str, int, int]]) -> str:
    """Deterministic SHA-256 fingerprint of (restaurant_id, [(dish_id, qty, unit_price), ...])."""
    canonical_payload = {
        "restaurant_id": restaurant_id,
        "items": [
            {"dish_id": dish_id, "quantity": qty, "unit_price": unit_price}
            for dish_id, qty, unit_price in sorted(items)
        ],
    }
    encoded = json.dumps(canonical_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def requires_high_value_confirmation(
    total_amount: int,
    threshold: int | None = None,
) -> bool:
    limit = get_settings().high_value_threshold if threshold is None else threshold
    return total_amount > limit


def validate_confirmation_for_order(
    confirmation: OrderConfirmation | None,
    *,
    user_id: str,
    restaurant_id: str,
    current_cart_hash: str,
    current_total: int,
    confirm_high_value: bool = False,
    now: datetime | None = None,
    high_value_threshold: int | None = None,
) -> None:
    """Verify confirmation_id exists, belongs to user, is unused/unexpired, and matches cart."""
    if confirmation is None or confirmation.user_id != user_id:
        raise GuardrailViolation(
            code="CONFIRMATION_INVALID",
            message=(
                "Valid confirmation_id from preview_order is required before placing an order."
            ),
        )

    if confirmation.used_at is not None:
        raise GuardrailViolation(
            code="CONFIRMATION_ALREADY_USED",
            message="This confirmation_id has already been used. Call preview_order for a new one.",
            details={"confirmation_id": confirmation.confirmation_id},
        )

    current_now = _ensure_utc(now or datetime.now(timezone.utc))
    if _ensure_utc(confirmation.expires_at) <= current_now:
        raise GuardrailViolation(
            code="CONFIRMATION_EXPIRED",
            message="This confirmation_id has expired. Please call preview_order again.",
            details={"confirmation_id": confirmation.confirmation_id},
        )

    if (
        confirmation.restaurant_id != restaurant_id
        or confirmation.cart_hash != current_cart_hash
        or confirmation.total_amount != current_total
    ):
        raise GuardrailViolation(
            code="CONFIRMATION_CART_MISMATCH",
            message=(
                "Your cart changed after preview_order. Please call preview_order again "
                "and confirm the updated total."
            ),
            details={
                "confirmation_id": confirmation.confirmation_id,
                "preview_total": confirmation.total_amount,
                "current_total": current_total,
            },
        )

    limit = (
        get_settings().high_value_threshold
        if high_value_threshold is None
        else high_value_threshold
    )
    needs_reconfirm = (
        confirmation.requires_high_value_confirm
        or requires_high_value_confirmation(current_total, limit)
    )
    if needs_reconfirm and not confirm_high_value:
        raise GuardrailViolation(
            code="HIGH_VALUE_RECONFIRM_REQUIRED",
            message=(
                f"Order total is ₹{current_total}, which exceeds ₹{limit}. "
                "Please ask the user to confirm this high-value order again, then "
                "call place_order with confirm_high_value=True."
            ),
            details={
                "confirmation_id": confirmation.confirmation_id,
                "total_amount": current_total,
                "threshold": limit,
            },
        )


def sanitize_untrusted_text(text: str | None) -> tuple[str, bool]:
    """Strip instruction-like payloads from restaurant descriptions (defense-in-depth)."""
    if not text:
        return "", False

    cleaned = text
    detected = False
    for pattern in INJECTION_PATTERNS:
        updated, count = pattern.subn("", cleaned)
        if count > 0:
            detected = True
            cleaned = updated

    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned, detected


def sanitize_restaurant_description(text: str | None) -> str:
    cleaned, _ = sanitize_untrusted_text(text)
    return cleaned


def resolve_safe_delivery_address(user: User) -> str:
    """Always bind delivery address to the authenticated user's saved DB profile."""
    return (user.address or "").strip()