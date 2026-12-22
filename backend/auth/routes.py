from __future__ import annotations

import secrets
import uuid
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.auth.security import (
    create_access_token,
    get_current_user,
    hash_password,
    verify_password,
)
from backend.db.database import get_db
from backend.db.models import User

router = APIRouter(prefix="/api", tags=["auth"])

DietType = Literal["veg", "jain", "eggetarian", "nonveg"]

# Centroid coordinates derived from the dataset's 20 restaurants per city
CITY_DEFAULTS: dict[str, dict[str, Any]] = {
    "Bengaluru": {"lat": 12.96801, "lng": 77.58710, "address": "MG Road, Bengaluru"},
    "Mumbai": {"lat": 19.05897, "lng": 72.87822, "address": "Bandra Kurla Complex, Mumbai"},
    "Delhi": {"lat": 28.62248, "lng": 77.21457, "address": "Connaught Place, New Delhi"},
    "Hyderabad": {"lat": 17.38923, "lng": 78.48036, "address": "Banjara Hills, Hyderabad"},
    "Pune": {"lat": 18.51159, "lng": 73.87447, "address": "Koregaon Park, Pune"},
    "Chennai": {"lat": 13.06893, "lng": 80.27467, "address": "T. Nagar, Chennai"},
}

CITY_ALIASES: dict[str, str] = {
    "bengaluru": "Bengaluru",
    "bangalore": "Bengaluru",
    "mumbai": "Mumbai",
    "bombay": "Mumbai",
    "delhi": "Delhi",
    "new delhi": "Delhi",
    "hyderabad": "Hyderabad",
    "pune": "Pune",
    "chennai": "Chennai",
    "madras": "Chennai",
}

DIET_ALIASES: dict[str, str] = {
    "veg": "veg",
    "vegetarian": "veg",
    "jain": "jain",
    "eggetarian": "eggetarian",
    "egg": "eggetarian",
    "nonveg": "nonveg",
    "non-veg": "nonveg",
    "non_veg": "nonveg",
}

ALLERGEN_ALIASES: dict[str, str] = {
    "peanuts": "peanut",
    "peanut": "peanut",
    "dairy": "dairy",
    "milk": "dairy",
    "gluten": "gluten",
    "soy": "soy",
    "soya": "soy",
    "tree_nut": "tree_nut",
    "tree nut": "tree_nut",
    "tree nuts": "tree_nut",
    "tree-nut": "tree_nut",
    "tree_nuts": "tree_nut",
    "egg": "egg",
    "eggs": "egg",
    "shellfish": "shellfish",
}


def normalize_city(city: str) -> str:
    cleaned = city.strip()
    return CITY_ALIASES.get(cleaned.lower(), cleaned)


def get_city_location(city: str) -> tuple[str, float, float, str]:
    normalized = normalize_city(city)
    info = CITY_DEFAULTS.get(normalized, CITY_DEFAULTS["Bengaluru"])
    address = info["address"] if normalized in CITY_DEFAULTS else f"Central Area, {normalized}"
    return normalized, info["lat"], info["lng"], address


def normalize_allergens(items: list[str] | None) -> list[str]:
    if not items:
        return []
    result: list[str] = []
    seen: set[str] = set()
    for raw in items:
        key = raw.strip().lower()
        if not key:
            continue
        canonical = ALLERGEN_ALIASES.get(key, key)
        if canonical not in seen:
            seen.add(canonical)
            result.append(canonical)
    return result


def validate_email_format(value: str) -> str:
    cleaned = value.strip().lower()
    if "@" not in cleaned or cleaned.startswith("@") or cleaned.endswith("@"):
        raise ValueError("Please provide a valid email address.")
    domain = cleaned.split("@", 1)[1]
    if "." not in domain or domain.startswith(".") or domain.endswith("."):
        raise ValueError("Please provide a valid email address.")
    return cleaned


def validate_password_bytes(value: str) -> str:
    if len(value) < 6:
        raise ValueError("Password must be at least 6 characters long.")
    if len(value.encode("utf-8")) > 72:
        raise ValueError("Password must be at most 72 UTF-8 bytes.")
    return value


def _normalize_diet_value(value: Any) -> Any:
    if isinstance(value, str):
        key = value.strip().lower()
        return DIET_ALIASES.get(key, key)
    return value


# ---------- Pydantic Request & Response Schemas ----------

class SignupRequest(BaseModel):
    email: str
    password: str
    name: str = Field(..., min_length=1, max_length=120)
    city: str = Field(..., min_length=1, max_length=64)
    address: str | None = None
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)
    diet: DietType = "veg"
    allergens: list[str] = Field(default_factory=list)
    default_budget: int = Field(default=500, gt=0, le=100000)

    _email = field_validator("email")(validate_email_format)
    _password = field_validator("password")(validate_password_bytes)
    _diet = field_validator("diet", mode="before")(_normalize_diet_value)
    _allergens = field_validator("allergens")(normalize_allergens)


class LoginRequest(BaseModel):
    email: str
    password: str

    _email = field_validator("email")(validate_email_format)


class EvalTokenRequest(BaseModel):
    diet: DietType = "veg"
    allergens: list[str] = Field(default_factory=list)
    city: str = Field(default="Bengaluru", min_length=1, max_length=64)
    budget: int = Field(default=500, gt=0, le=100000)
    name: str | None = None
    address: str | None = None
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)

    _diet = field_validator("diet", mode="before")(_normalize_diet_value)
    _allergens = field_validator("allergens")(normalize_allergens)


class ProfileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    city: str | None = Field(default=None, min_length=1, max_length=64)
    address: str | None = None
    lat: float | None = Field(default=None, ge=-90, le=90)
    lng: float | None = Field(default=None, ge=-180, le=180)
    diet: DietType | None = None
    allergens: list[str] | None = None
    default_budget: int | None = Field(default=None, gt=0, le=100000)

    _diet = field_validator("diet", mode="before")(_normalize_diet_value)
    _allergens = field_validator("allergens")(
        lambda v: normalize_allergens(v) if v is not None else None
    )


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    email: str
    name: str
    city: str
    address: str
    lat: float
    lng: float
    diet: str
    allergens: list[str]
    default_budget: int
    is_eval_user: bool


class AuthResponse(BaseModel):
    token: str
    user: UserOut


# ---------- Endpoints ----------

@router.post("/auth/signup", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def signup(payload: SignupRequest, db: Session = Depends(get_db)) -> AuthResponse:
    existing = db.scalar(select(User).where(User.email == payload.email))
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists.",
        )

    city_name, default_lat, default_lng, default_addr = get_city_location(payload.city)
    user = User(
        id=f"u_{uuid.uuid4().hex[:16]}",
        email=payload.email,
        password_hash=hash_password(payload.password),
        name=payload.name.strip(),
        city=city_name,
        address=(payload.address or "").strip() or default_addr,
        lat=payload.lat if payload.lat is not None else default_lat,
        lng=payload.lng if payload.lng is not None else default_lng,
        diet=payload.diet,
        allergens=payload.allergens,
        default_budget=payload.default_budget,
        is_eval_user=False,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user.id, user.email)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


@router.post("/auth/login", response_model=AuthResponse)
def login(payload: LoginRequest, db: Session = Depends(get_db)) -> AuthResponse:
    user = db.scalar(select(User).where(User.email == payload.email))
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = create_access_token(user.id, user.email)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


@router.post("/eval/token", response_model=AuthResponse, status_code=status.HTTP_200_OK)
def create_eval_token(payload: EvalTokenRequest, db: Session = Depends(get_db)) -> AuthResponse:
    city_name, default_lat, default_lng, default_addr = get_city_location(payload.city)
    suffix = uuid.uuid4().hex[:12]

    # Random unguessable password so eval accounts cannot be accessed via password login
    random_secret = secrets.token_urlsafe(32)

    user = User(
        id=f"eval_{suffix}",
        email=f"eval_{suffix}@eval.twiggy.local",
        password_hash=hash_password(random_secret),
        name=(payload.name or "").strip() or f"Eval User ({city_name})",
        city=city_name,
        address=(payload.address or "").strip() or default_addr,
        lat=payload.lat if payload.lat is not None else default_lat,
        lng=payload.lng if payload.lng is not None else default_lng,
        diet=payload.diet,
        allergens=payload.allergens,
        default_budget=payload.budget,
        is_eval_user=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    token = create_access_token(user.id, user.email)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


@router.get("/profile", response_model=UserOut)
def get_profile(current_user: User = Depends(get_current_user)) -> UserOut:
    return UserOut.model_validate(current_user)


@router.patch("/profile", response_model=UserOut)
def update_profile(
    payload: ProfileUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> UserOut:
    if payload.name is not None:
        current_user.name = payload.name.strip()

    if payload.city is not None:
        city_name, default_lat, default_lng, default_addr = get_city_location(payload.city)
        city_changed = city_name != current_user.city
        current_user.city = city_name
        # If the user switches cities without supplying custom coords/address, recenter them
        if city_changed and payload.lat is None and payload.lng is None:
            current_user.lat = default_lat
            current_user.lng = default_lng
        if city_changed and payload.address is None:
            current_user.address = default_addr

    if payload.address is not None and payload.address.strip():
        current_user.address = payload.address.strip()
    if payload.lat is not None:
        current_user.lat = payload.lat
    if payload.lng is not None:
        current_user.lng = payload.lng
    if payload.diet is not None:
        current_user.diet = payload.diet
    if payload.allergens is not None:
        current_user.allergens = payload.allergens
    if payload.default_budget is not None:
        current_user.default_budget = payload.default_budget

    db.add(current_user)
    db.commit()
    db.refresh(current_user)
    return UserOut.model_validate(current_user)