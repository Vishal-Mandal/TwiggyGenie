from __future__ import annotations

from sqlalchemy import select

from backend.auth.routes import get_city_location
from backend.auth.security import hash_password
from backend.db.database import SessionLocal
from backend.db.models import User

DEMO_PASSWORD = "TwiggyDemo123!"

DEMO_USERS = [
    {
        "id": "demo_veg_blr",
        "email": "demo_veg@twiggy.app",
        "name": "Aarav (Demo · Veg, No Peanut)",
        "city": "Bengaluru",
        "diet": "veg",
        "allergens": ["peanut"],
        "default_budget": 400,
    },
    {
        "id": "demo_jain_bom",
        "email": "demo_jain@twiggy.app",
        "name": "Meera (Demo · Jain)",
        "city": "Mumbai",
        "diet": "jain",
        "allergens": [],
        "default_budget": 500,
    },
    {
        "id": "demo_nonveg_maa",
        "email": "demo_nonveg@twiggy.app",
        "name": "Karthik (Demo · Non-Veg, No Shellfish)",
        "city": "Chennai",
        "diet": "nonveg",
        "allergens": ["shellfish"],
        "default_budget": 600,
    },
]


def seed_demo_users() -> None:
    created = 0
    existing = 0
    with SessionLocal() as db:
        for spec in DEMO_USERS:
            found = db.scalar(select(User).where(User.email == spec["email"]))
            if found is not None:
                existing += 1
                continue

            city_name, lat, lng, address = get_city_location(spec["city"])
            db.add(
                User(
                    id=spec["id"],
                    email=spec["email"],
                    password_hash=hash_password(DEMO_PASSWORD),
                    name=spec["name"],
                    city=city_name,
                    address=address,
                    lat=lat,
                    lng=lng,
                    diet=spec["diet"],
                    allergens=spec["allergens"],
                    default_budget=spec["default_budget"],
                    is_eval_user=False,
                )
            )
            created += 1
        db.commit()

    print(f"Demo users ready | created={created} | already_existed={existing}")


if __name__ == "__main__":
    seed_demo_users()