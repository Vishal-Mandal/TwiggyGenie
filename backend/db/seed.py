import json
from pathlib import Path

from sqlalchemy import func, select

from backend.db.database import Base, SessionLocal, engine
from backend.db.models import Dish, Restaurant

DATA_DIR = Path(__file__).resolve().parents[2] / "data"


def seed_catalog() -> None:
    # Create all tables defined on Base if they do not already exist
    Base.metadata.create_all(bind=engine)

    with open(DATA_DIR / "restaurants.json", "r", encoding="utf-8") as f:
        restaurants_data = json.load(f)
    with open(DATA_DIR / "dishes.json", "r", encoding="utf-8") as f:
        dishes_data = json.load(f)

    with SessionLocal() as db:
        # 1. Upsert restaurants preserving exact IDs (R001..R120)
        existing_r = {r.id: r for r in db.scalars(select(Restaurant)).all()}
        new_r = []
        for row in restaurants_data:
            if row["id"] in existing_r:
                obj = existing_r[row["id"]]
                for key, val in row.items():
                    setattr(obj, key, val)
            else:
                new_r.append(Restaurant(**row))
        if new_r:
            db.add_all(new_r)
        db.flush()

        # 2. Upsert dishes preserving exact IDs (D0001..D3000)
        existing_d = {d.id: d for d in db.scalars(select(Dish)).all()}
        new_d = []
        for row in dishes_data:
            if row["id"] in existing_d:
                obj = existing_d[row["id"]]
                for key, val in row.items():
                    setattr(obj, key, val)
            else:
                new_d.append(Dish(**row))
        if new_d:
            db.add_all(new_d)

        db.commit()

        r_count = db.scalar(select(func.count()).select_from(Restaurant))
        d_count = db.scalar(select(func.count()).select_from(Dish))
        closed_count = db.scalar(
            select(func.count()).select_from(Restaurant).where(Restaurant.is_open.is_(False))
        )
        zero_spice = db.scalar(
            select(func.count()).select_from(Dish).where(Dish.spice_level == 0)
        )
        print(
            f"Seed complete | restaurants={r_count} (closed={closed_count}) "
            f"| dishes={d_count} (spice_level_0={zero_spice})"
        )


if __name__ == "__main__":
    seed_catalog()