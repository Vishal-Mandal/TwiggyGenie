from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Database
    database_url: str

    # Auth
    jwt_secret_key: str
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 1440

    # LLM (Gemini)
    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash-lite"

    # App & Business Rules
    app_env: str = "development"
    cors_origins: str = "http://localhost:5173,http://localhost:8000"
    order_step_seconds: int = 15
    high_value_threshold: int = 2000
    confirmation_ttl_minutes: int = 10
    mcp_base_url: str = "http://localhost:8000/mcp"

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()