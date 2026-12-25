import { useEffect, useRef, useState } from "react";
import {
    AlertCircle,
    ArrowRight,
    Check,
    Clock,
    Coffee,
    Cookie,
    Flame,
    Loader2,
    Lock,
    MapPin,
    Salad,
    Soup,
    Star,
    Store,
    UtensilsCrossed,
} from "lucide-react";
import { addCartItem, ApiError, fetchCart } from "../lib/api";
import type { CartState, ToolCallTrace } from "../types";

export interface DishCardItem {
    dish_id: string;
    name: string;
    restaurant_id?: string;
    restaurant_name?: string;
    price: number;
    rating?: number;
    eta_minutes?: number;
    veg_type?: string;
    jain_friendly?: boolean;
    spice_level?: number;
    allergens: string[];
}

export interface RestaurantCardItem {
    restaurant_id: string;
    name: string;
    cuisine?: string;
    city?: string;
    rating?: number;
    is_open?: boolean;
    eta_minutes?: number;
    price_band?: string;
    safe_dish_count?: number;
    open_hours?: string;
}

export interface PreviewCardItem {
    confirmation_id: string;
    restaurant_name?: string;
    total_amount: number;
    eta_minutes?: number;
    delivery_address?: string;
    requires_high_value_confirmation: boolean;
    item_count?: number;
}

export interface ExtractedToolCards {
    dishes: DishCardItem[];
    restaurants: RestaurantCardItem[];
    preview: PreviewCardItem | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return null;
}

function asString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

function asStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseToolPayload(raw: unknown): Record<string, unknown> | null {
    if (!raw) return null;
    if (typeof raw === "string") {
        try {
            return asRecord(JSON.parse(raw));
        } catch {
            return null;
        }
    }
    const obj = asRecord(raw);
    if (!obj) return null;

    // Handle MCP content array wrapper if ever passed through raw
    if (Array.isArray(obj.content) && obj.content.length > 0) {
        const first = asRecord(obj.content[0]);
        if (first && typeof first.text === "string") {
            try {
                const nested = asRecord(JSON.parse(first.text));
                if (nested) return nested;
            } catch {
                // Fall through to returning obj
            }
        }
    }
    return obj;
}

export function extractCardsFromToolCalls(toolCalls: ToolCallTrace[]): ExtractedToolCards {
    const dishes: DishCardItem[] = [];
    const seenDishes = new Set<string>();
    const restaurants: RestaurantCardItem[] = [];
    const seenRestaurants = new Set<string>();
    let preview: PreviewCardItem | null = null;

    for (const tc of toolCalls) {
        if (tc.is_error || tc.status === "running") continue;
        const payload = parseToolPayload(tc.result);
        if (!payload) continue;

        if (tc.name === "get_menu") {
            const restObj = asRecord(payload.restaurant);
            const fallbackRestId = asString(payload.restaurant_id) ?? asString(restObj?.id);
            const fallbackRestName =
                asString(payload.restaurant_name) ??
                asString(restObj?.name) ??
                asString(payload.name);
            const fallbackEta = asNumber(payload.eta_minutes) ?? asNumber(restObj?.eta_minutes);

            const rawList = Array.isArray(payload.dishes)
                ? payload.dishes
                : Array.isArray(payload.menu)
                    ? payload.menu
                    : Array.isArray(payload.items)
                        ? payload.items
                        : [];

            for (const entry of rawList) {
                const item = asRecord(entry);
                if (!item) continue;
                const dishId = asString(item.dish_id) ?? asString(item.id);
                const name = asString(item.name) ?? asString(item.dish_name);
                const price = asNumber(item.price) ?? asNumber(item.unit_price);
                if (!dishId || !name || price === undefined || seenDishes.has(dishId)) continue;

                seenDishes.add(dishId);
                dishes.push({
                    dish_id: dishId,
                    name,
                    restaurant_id: asString(item.restaurant_id) ?? fallbackRestId,
                    restaurant_name: asString(item.restaurant_name) ?? fallbackRestName,
                    price,
                    rating: asNumber(item.rating),
                    eta_minutes:
                        asNumber(item.eta_minutes) ??
                        asNumber(item.total_eta_minutes) ??
                        asNumber(item.prep_minutes) ??
                        fallbackEta,
                    veg_type: asString(item.veg_type),
                    jain_friendly: Boolean(item.jain_friendly),
                    spice_level: asNumber(item.spice_level),
                    allergens: asStringArray(item.allergens),
                });
            }
        } else if (tc.name === "search_restaurants") {
            const rawList = Array.isArray(payload.restaurants)
                ? payload.restaurants
                : Array.isArray(payload.results)
                    ? payload.results
                    : [];

            for (const entry of rawList) {
                const r = asRecord(entry);
                if (!r) continue;
                const restId = asString(r.restaurant_id) ?? asString(r.id);
                const name = asString(r.name) ?? asString(r.restaurant_name);
                if (!restId || !name || seenRestaurants.has(restId)) continue;

                seenRestaurants.add(restId);
                restaurants.push({
                    restaurant_id: restId,
                    name,
                    cuisine: asString(r.cuisine),
                    city: asString(r.city),
                    rating: asNumber(r.rating),
                    is_open: typeof r.is_open === "boolean" ? r.is_open : undefined,
                    eta_minutes:
                        asNumber(r.eta_minutes) ??
                        asNumber(r.estimated_eta_minutes) ??
                        asNumber(r.avg_eta_minutes),
                    price_band: asString(r.price_band),
                    safe_dish_count:
                        asNumber(r.safe_dish_count) ??
                        asNumber(r.matching_dish_count) ??
                        asNumber(r.dish_count),
                    open_hours: asString(r.open_hours),
                });
            }
        } else if (tc.name === "preview_order") {
            const confId = asString(payload.confirmation_id);
            const total = asNumber(payload.total_amount);
            if (confId && total !== undefined) {
                const items = Array.isArray(payload.items) ? payload.items : [];
                preview = {
                    confirmation_id: confId,
                    restaurant_name: asString(payload.restaurant_name),
                    total_amount: total,
                    eta_minutes: asNumber(payload.eta_minutes),
                    delivery_address: asString(payload.delivery_address),
                    requires_high_value_confirmation: Boolean(
                        payload.requires_high_value_confirmation,
                    ),
                    item_count: asNumber(payload.item_count) ?? (items.length || undefined),
                };
            }
        }
    }

    return { dishes, restaurants, preview };
}

function formatINR(amount: number): string {
    return `₹${Math.round(amount).toLocaleString("en-IN")}`;
}

function DishCategoryIcon({ name }: { name: string }) {
    const lower = name.toLowerCase();
    if (/chai|coffee|tea|latte|lassi|shake|juice|mojito|soda|drink/.test(lower)) {
        return <Coffee className="h-5 w-5 text-ink" strokeWidth={1.7} />;
    }
    if (/cake|gulab|jamun|halwa|brownie|ice cream|kulfi|dessert|payasam|laddu|cookie|pastry/.test(lower)) {
        return <Cookie className="h-5 w-5 text-ink" strokeWidth={1.7} />;
    }
    if (/salad|bowl|sprout|fruit|quinoa|healthy|grilled/.test(lower)) {
        return <Salad className="h-5 w-5 text-ink" strokeWidth={1.7} />;
    }
    if (/soup|dal|curry|masala|gravy|korma|kadai|makhani|sambar|rasam|noodle|ramen/.test(lower)) {
        return <Soup className="h-5 w-5 text-ink" strokeWidth={1.7} />;
    }
    return <UtensilsCrossed className="h-5 w-5 text-ink" strokeWidth={1.7} />;
}

function FSSAIBadge({ vegType }: { vegType?: string }) {
    const normalized = (vegType ?? "").toLowerCase();
    if (!normalized) return null;
    const isNonVeg = normalized.includes("non");
    const isEgg = normalized.includes("egg");
    const borderClass = isNonVeg
        ? "border-red-700"
        : isEgg
            ? "border-amber-600"
            : "border-safe";
    const dotClass = isNonVeg
        ? "bg-red-700"
        : isEgg
            ? "bg-amber-600"
            : "bg-safe";

    return (
        <span
            title={isNonVeg ? "Non-Veg" : isEgg ? "Eggetarian" : "Vegetarian"}
            className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${borderClass}`}
        >
            <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
        </span>
    );
}

function SpiceMeter({ level }: { level: number }) {
    const clamped = Math.max(0, Math.min(5, Math.round(level)));
    return (
        <div
            className="flex items-center gap-0.5"
            aria-label={`Spice level ${clamped} out of 5`}
            title={`Spice ${clamped}/5`}
        >
            {[1, 2, 3, 4, 5].map((idx) => (
                <span
                    key={idx}
                    className={`h-1.5 w-2.5 rounded-full ${idx <= clamped ? "bg-brand" : "bg-black/10"
                        }`}
                />
            ))}
        </div>
    );
}

interface DishCarouselProps {
    dishes: DishCardItem[];
    restaurants: RestaurantCardItem[];
    expanded: boolean;
    token: string;
    onCartUpdate: (cart: CartState) => void;
    onOpenCart?: () => void;
    onPromptSend: (prompt: string) => void;
}

export function DishCarousel({
    dishes,
    restaurants,
    expanded,
    token,
    onCartUpdate,
    onOpenCart,
    onPromptSend,
}: DishCarouselProps) {
    const [busyDishId, setBusyDishId] = useState<string | null>(null);
    const [addedDishId, setAddedDishId] = useState<string | null>(null);
    const [cardError, setCardError] = useState<{
        dishId: string;
        code?: string;
        message: string;
    } | null>(null);
    const addedTimerRef = useRef<number | null>(null);

    useEffect(() => {
        return () => {
            if (addedTimerRef.current !== null) {
                window.clearTimeout(addedTimerRef.current);
            }
        };
    }, []);

    async function handleAddDish(
        dish: DishCardItem,
        opts?: { replaceCart?: boolean; openCartAfter?: boolean },
    ) {
        if (busyDishId) return;
        setCardError(null);
        setBusyDishId(dish.dish_id);

        try {
            await addCartItem(token, dish.dish_id, 1, {
                setQuantity: false,
                replaceCart: opts?.replaceCart ?? false,
            });
            const nextCart = await fetchCart(token);
            onCartUpdate(nextCart);

            setAddedDishId(dish.dish_id);
            if (addedTimerRef.current !== null) {
                window.clearTimeout(addedTimerRef.current);
            }
            addedTimerRef.current = window.setTimeout(() => {
                setAddedDishId((curr) => (curr === dish.dish_id ? null : curr));
            }, 1800);

            if (opts?.openCartAfter) {
                onOpenCart?.();
            }
        } catch (err) {
            if (err instanceof ApiError) {
                setCardError({
                    dishId: dish.dish_id,
                    code: err.code,
                    message: err.message,
                });
            } else {
                setCardError({
                    dishId: dish.dish_id,
                    message: "Could not add dish right now.",
                });
            }
        } finally {
            setBusyDishId(null);
        }
    }

    const layoutClass = expanded
        ? "grid grid-cols-1 gap-3 sm:grid-cols-2"
        : "no-scrollbar -mx-1 flex gap-3 overflow-x-auto px-1 pb-1.5 snap-x snap-mandatory";

    if (dishes.length > 0) {
        return (
            <div className={layoutClass}>
                {dishes.map((dish) => {
                    const isBusy = busyDishId === dish.dish_id;
                    const isAdded = addedDishId === dish.dish_id;
                    const err = cardError?.dishId === dish.dish_id ? cardError : null;
                    const needsReplace = err?.code === "DIFFERENT_RESTAURANT";

                    return (
                        <article
                            key={dish.dish_id}
                            className={`${expanded ? "w-full" : "w-[252px] shrink-0 snap-start"
                                } genie-card-shadow flex flex-col justify-between rounded-[22px] border border-black/[0.04] bg-white p-3.5 transition hover:-translate-y-0.5`}
                        >
                            {/* Top Meta: Name + Rating */}
                            <div>
                                <div className="flex items-start justify-between gap-2">
                                    <div className="flex min-w-0 items-center gap-1.5">
                                        <FSSAIBadge vegType={dish.veg_type} />
                                        <h4 className="truncate font-display text-[13.5px] font-bold text-ink">
                                            {dish.name}
                                        </h4>
                                    </div>
                                    {dish.rating !== undefined && (
                                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-surface-elev px-2 py-0.5 text-[11px] font-semibold text-ink tabular-nums">
                                            <Star className="h-3 w-3 fill-ink text-ink" />
                                            {dish.rating.toFixed(1)}
                                        </span>
                                    )}
                                </div>

                                {/* Price + Authentic Metadata (replaces fake strikethrough) */}
                                <div className="mt-1.5 flex items-baseline gap-2">
                                    <span className="font-display text-[22px] font-extrabold leading-none tracking-tight text-ink tabular-nums">
                                        {formatINR(dish.price)}
                                    </span>
                                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-ink-dim">
                                        {dish.eta_minutes !== undefined && (
                                            <span className="inline-flex items-center gap-0.5">
                                                <Clock className="h-3 w-3" />
                                                {Math.round(dish.eta_minutes)}m
                                            </span>
                                        )}
                                        {dish.jain_friendly && (
                                            <span className="rounded bg-green-50 px-1.5 py-0.5 text-[10px] font-semibold text-safe">
                                                Jain
                                            </span>
                                        )}
                                    </span>
                                </div>

                                {/* Editorial Zero-Photo Tile */}
                                <div className="mt-3 flex flex-col justify-between rounded-2xl border border-line/70 bg-surface-elev p-3">
                                    <div className="flex items-center gap-2.5">
                                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white shadow-sm">
                                            <DishCategoryIcon name={dish.name} />
                                        </div>
                                        <div className="min-w-0 flex-1">
                                            <p className="truncate text-[12px] font-semibold text-ink">
                                                {dish.restaurant_name || "Twiggy Partner"}
                                            </p>
                                            <p className="font-mono text-[10px] text-ink-dim">
                                                {dish.dish_id}
                                            </p>
                                        </div>
                                    </div>

                                    <div className="mt-3 flex items-center justify-between gap-2">
                                        {dish.spice_level !== undefined ? (
                                            <div className="flex items-center gap-1.5">
                                                <Flame
                                                    className={`h-3 w-3 ${dish.spice_level >= 3
                                                            ? "text-brand"
                                                            : "text-ink-dim"
                                                        }`}
                                                />
                                                <SpiceMeter level={dish.spice_level} />
                                            </div>
                                        ) : (
                                            <span />
                                        )}

                                        {dish.allergens.length > 0 ? (
                                            <span className="truncate rounded-full bg-white px-2 py-0.5 text-[10px] font-medium capitalize text-ink-muted">
                                                {dish.allergens.slice(0, 2).join(", ")}
                                            </span>
                                        ) : (
                                            <span className="rounded-full bg-green-50 px-2 py-0.5 text-[10px] font-semibold text-safe">
                                                Allergen-free
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Dual Pill Actions (exact Panel 2 rhythm) */}
                            <div className="mt-3">
                                <div className="flex items-center gap-2">
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() =>
                                            void handleAddDish(dish, { openCartAfter: true })
                                        }
                                        className="flex-1 rounded-full border border-line-strong bg-white px-3 py-2 text-[11.5px] font-semibold text-ink transition hover:border-ink/40 hover:bg-surface-elev disabled:opacity-50"
                                    >
                                        Order Now
                                    </button>
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => void handleAddDish(dish)}
                                        className={`inline-flex flex-1 items-center justify-center gap-1 rounded-full px-3 py-2 text-[11.5px] font-semibold text-white transition disabled:opacity-60 ${isAdded
                                                ? "bg-safe"
                                                : "bg-ink hover:bg-black/85"
                                            }`}
                                    >
                                        {isBusy ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : isAdded ? (
                                            <>
                                                <Check className="h-3.5 w-3.5" />
                                                Added
                                            </>
                                        ) : (
                                            "Add to Cart"
                                        )}
                                    </button>
                                </div>

                                {err && (
                                    <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 rounded-xl bg-amber-50 px-2.5 py-1.5 text-[10.5px] text-warn">
                                        <span className="flex items-center gap-1">
                                            <AlertCircle className="h-3 w-3 shrink-0" />
                                            <span>{err.message}</span>
                                        </span>
                                        {needsReplace && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void handleAddDish(dish, { replaceCart: true })
                                                }
                                                className="rounded-full bg-brand px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-brand-hover"
                                            >
                                                Replace cart
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        </article>
                    );
                })}
            </div>
        );
    }

    if (restaurants.length > 0) {
        return (
            <div className={layoutClass}>
                {restaurants.map((rest) => (
                    <article
                        key={rest.restaurant_id}
                        className={`${expanded ? "w-full" : "w-[238px] shrink-0 snap-start"
                            } genie-card-shadow flex flex-col justify-between rounded-[22px] border border-black/[0.04] bg-white p-3.5 transition hover:-translate-y-0.5`}
                    >
                        <div>
                            <div className="flex items-start justify-between gap-2">
                                <h4 className="truncate font-display text-[13.5px] font-bold text-ink">
                                    {rest.name}
                                </h4>
                                {rest.rating !== undefined && (
                                    <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-surface-elev px-2 py-0.5 text-[11px] font-semibold text-ink tabular-nums">
                                        <Star className="h-3 w-3 fill-ink text-ink" />
                                        {rest.rating.toFixed(1)}
                                    </span>
                                )}
                            </div>

                            <div className="mt-1.5 flex items-center gap-2 text-[11px] text-ink-dim">
                                <span>{rest.cuisine || "Kitchen"}</span>
                                {rest.is_open !== undefined && (
                                    <span
                                        className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${rest.is_open
                                                ? "bg-green-50 text-safe"
                                                : "bg-red-50 text-brand"
                                            }`}
                                    >
                                        <span
                                            className={`h-1.5 w-1.5 rounded-full ${rest.is_open ? "bg-safe" : "bg-brand"
                                                }`}
                                        />
                                        {rest.is_open ? "Open" : "Closed"}
                                    </span>
                                )}
                            </div>

                            <div className="mt-3 flex items-center gap-2.5 rounded-2xl border border-line/70 bg-surface-elev p-3">
                                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white shadow-sm">
                                    <Store className="h-5 w-5 text-ink" strokeWidth={1.7} />
                                </div>
                                <div className="min-w-0 flex-1 text-[11px]">
                                    <p className="font-medium text-ink">
                                        {rest.eta_minutes !== undefined
                                            ? `~${Math.round(rest.eta_minutes)} min delivery`
                                            : rest.open_hours || rest.city || "Live menu"}
                                    </p>
                                    <p className="truncate text-ink-dim">
                                        {rest.safe_dish_count !== undefined
                                            ? `${rest.safe_dish_count} safe dishes`
                                            : rest.restaurant_id}
                                        {rest.price_band ? ` · ${rest.price_band}` : ""}
                                    </p>
                                </div>
                            </div>
                        </div>

                        <button
                            type="button"
                            onClick={() =>
                                onPromptSend(
                                    `Show me the menu for ${rest.name} (${rest.restaurant_id})`,
                                )
                            }
                            className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-full bg-ink px-3.5 py-2 text-[11.5px] font-semibold text-white transition hover:bg-black/85"
                        >
                            View Menu
                            <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                    </article>
                ))}
            </div>
        );
    }

    return null;
}

export function OrderPreviewCard({
    preview,
    onOpenCart,
}: {
    preview: PreviewCardItem;
    onOpenCart?: () => void;
}) {
    const isHighValue = preview.requires_high_value_confirmation;

    return (
        <div
            className={`genie-card-shadow overflow-hidden rounded-[22px] border bg-white ${isHighValue ? "border-brand/35" : "border-black/[0.05]"
                }`}
        >
            {isHighValue && <div className="h-1 w-full bg-brand" />}
            <div className="p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-dim">
                        Order Preview
                    </span>
                    {isHighValue ? (
                        <span className="rounded-full bg-brand-muted px-2.5 py-0.5 text-[10.5px] font-semibold text-brand">
                            High-value · 2-step confirmation
                        </span>
                    ) : (
                        <span className="rounded-full bg-surface-elev px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-ink-muted">
                            {preview.confirmation_id}
                        </span>
                    )}
                </div>

                <div className="mt-2 flex items-baseline justify-between gap-3">
                    <div>
                        <p className="font-display text-base font-bold text-ink">
                            {preview.restaurant_name || "Current Cart"}
                        </p>
                        <p className="mt-0.5 text-xs text-ink-muted">
                            {preview.item_count ? `${preview.item_count} item(s)` : "Ready"}
                            {preview.eta_minutes !== undefined
                                ? ` · ~${Math.round(preview.eta_minutes)} min ETA`
                                : ""}
                        </p>
                    </div>
                    <span className="font-display text-2xl font-extrabold tracking-tight text-ink tabular-nums">
                        {formatINR(preview.total_amount)}
                    </span>
                </div>

                {preview.delivery_address && (
                    <div className="mt-3 flex items-center gap-1.5 rounded-xl bg-surface-elev px-3 py-2 text-[11.5px] text-ink-muted">
                        <Lock className="h-3.5 w-3.5 shrink-0 text-brand" />
                        <MapPin className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                        <span className="truncate">{preview.delivery_address}</span>
                    </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-[10.5px] text-ink-dim">
                        {preview.confirmation_id}
                    </span>
                    {onOpenCart && (
                        <button
                            type="button"
                            onClick={onOpenCart}
                            className="rounded-full bg-ink px-3.5 py-1.5 text-[11px] font-semibold text-white transition hover:bg-black/85"
                        >
                            Review in Cart
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}