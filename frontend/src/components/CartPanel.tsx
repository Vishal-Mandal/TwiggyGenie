import { useEffect, useRef, useState } from "react";
import {
    AlertTriangle,
    Clock,
    Loader2,
    Lock,
    MapPin,
    Minus,
    Plus,
    ShieldAlert,
    ShoppingBag,
    Trash2,
    X,
} from "lucide-react";
import {
    ApiError,
    clearCart,
    fetchCart,
    placeOrder,
    previewOrder,
    removeCartItem,
    setCartItemQuantity,
} from "../lib/api";
import type { CartState, OrderPreview, OrderSummary, UserProfile } from "../types";

function formatINR(amount: number): string {
    return `₹${amount.toLocaleString("en-IN")}`;
}

interface CartPanelProps {
    token: string;
    user: UserProfile;
    cart: CartState | null;
    onCartChange: (cart: CartState) => void;
    onOrderPlaced: (order: OrderSummary) => void;
}

export default function CartPanel({
    token,
    user,
    cart,
    onCartChange,
    onOrderPlaced,
}: CartPanelProps) {
    const [busyDishId, setBusyDishId] = useState<string | null>(null);
    const [clearing, setClearing] = useState(false);
    const [confirmClear, setConfirmClear] = useState(false);
    const [previewBusy, setPreviewBusy] = useState(false);
    const [placing, setPlacing] = useState(false);
    const [preview, setPreview] = useState<OrderPreview | null>(null);
    const [hvStep, setHvStep] = useState<0 | 1>(0);
    const [error, setError] = useState<string | null>(null);

    const previewCartSigRef = useRef<string | null>(null);
    const previewBoxRef = useRef<HTMLDivElement | null>(null);

    const cartSignature = cart
        ? `${cart.restaurant_id ?? ""}|${cart.item_count}|${cart.total_amount}|${cart.items
            .map((i) => `${i.dish_id}:${i.quantity}`)
            .join(",")}`
        : "";

    // Drop stale preview only if the cart actually changes after preview opened
    useEffect(() => {
        if (!preview) return;
        if (
            !cart ||
            cart.items.length === 0 ||
            (previewCartSigRef.current !== null &&
                previewCartSigRef.current !== cartSignature)
        ) {
            previewCartSigRef.current = null;
            setPreview(null);
            setHvStep(0);
        }
    }, [cart, cartSignature, preview]);

    useEffect(() => {
        if (preview) {
            previewBoxRef.current?.scrollIntoView({
                behavior: "smooth",
                block: "nearest",
            });
        }
    }, [preview]);

    async function syncCartResult(raw: unknown) {
        if (
            raw &&
            typeof raw === "object" &&
            Array.isArray((raw as CartState).items)
        ) {
            onCartChange(raw as CartState);
        } else {
            const fresh = await fetchCart(token);
            onCartChange(fresh);
        }
    }

    function resetCheckout() {
        previewCartSigRef.current = null;
        setPreview(null);
        setHvStep(0);
        setError(null);
    }

    async function handleQtyChange(dishId: string, nextQty: number) {
        setError(null);
        setConfirmClear(false);
        setBusyDishId(dishId);
        try {
            const raw =
                nextQty <= 0
                    ? await removeCartItem(token, dishId)
                    : await setCartItemQuantity(token, dishId, nextQty);
            resetCheckout();
            await syncCartResult(raw);
        } catch (err) {
            setError(
                err instanceof ApiError ? err.message : "Could not update quantity.",
            );
        } finally {
            setBusyDishId(null);
        }
    }

    async function handleRemove(dishId: string) {
        setError(null);
        setConfirmClear(false);
        setBusyDishId(dishId);
        try {
            const raw = await removeCartItem(token, dishId);
            resetCheckout();
            await syncCartResult(raw);
        } catch (err) {
            setError(err instanceof ApiError ? err.message : "Could not remove item.");
        } finally {
            setBusyDishId(null);
        }
    }

    async function handleClear() {
        if (!confirmClear) {
            setConfirmClear(true);
            return;
        }
        setError(null);
        setClearing(true);
        try {
            const raw = await clearCart(token);
            resetCheckout();
            setConfirmClear(false);
            await syncCartResult(raw);
        } catch (err) {
            setError(err instanceof ApiError ? err.message : "Could not clear cart.");
            setConfirmClear(false);
        } finally {
            setClearing(false);
        }
    }

    async function handlePreview() {
        setError(null);
        setConfirmClear(false);
        setPreviewBusy(true);
        try {
            const next = await previewOrder(token);
            previewCartSigRef.current = cartSignature;
            setPreview(next);
            setHvStep(0);
        } catch (err) {
            setError(
                err instanceof ApiError
                    ? err.message
                    : "Could not generate order preview.",
            );
        } finally {
            setPreviewBusy(false);
        }
    }

    async function handlePlaceOrder() {
        if (!preview) return;
        if (preview.requires_high_value_confirmation && hvStep === 0) {
            setHvStep(1);
            return;
        }

        setError(null);
        setPlacing(true);
        try {
            const placed = await placeOrder(
                token,
                preview.confirmation_id,
                preview.requires_high_value_confirmation,
            );
            previewCartSigRef.current = null;
            setPreview(null);
            setHvStep(0);
            onOrderPlaced(placed);
        } catch (err) {
            setError(
                err instanceof ApiError ? err.message : "Could not place order.",
            );
        } finally {
            setPlacing(false);
        }
    }

    if (!cart || cart.items.length === 0) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
                <div className="genie-pill-shadow flex h-12 w-12 items-center justify-center rounded-full border border-black/[0.04] bg-white">
                    <ShoppingBag className="h-5 w-5 text-brand" />
                </div>
                <div className="space-y-1">
                    <p className="font-display text-sm font-bold tracking-tight text-ink">
                        Your bag is empty
                    </p>
                    <p className="max-w-[230px] text-xs leading-relaxed text-ink-muted">
                        Ask Genie or tap a dish card to add items — totals, budget, and
                        checkout gates sync live here.
                    </p>
                </div>
            </div>
        );
    }

    const budgetCap = Math.max(1, cart.default_budget || user.default_budget || 500);
    const budgetPct = Math.min(100, Math.round((cart.total_amount / budgetCap) * 100));
    const overBudget = cart.total_amount > budgetCap;
    const hasUnsafeItem = cart.items.some((i) => !i.is_safe);
    const isClosed = cart.restaurant_is_open === false;
    const isHighValue = cart.high_value_order || cart.total_amount > 2000;
    const controlsDisabled = previewBusy || placing || clearing;
    const hvThreshold = preview?.high_value_threshold ?? 2000;

    return (
        <div className="space-y-3">
            {/* Restaurant Summary */}
            <div className="genie-card-shadow flex items-start justify-between gap-2 rounded-2xl border border-black/[0.04] bg-white p-3.5">
                <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                        <p className="truncate font-display text-sm font-bold tracking-tight text-ink">
                            {cart.restaurant_name}
                        </p>
                        {isClosed && (
                            <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-warn">
                                Closed
                            </span>
                        )}
                    </div>
                    <p className="flex items-center gap-1.5 text-[11px] text-ink-dim">
                        <span className="font-mono">{cart.restaurant_id}</span>
                        <span>·</span>
                        <Clock className="h-3 w-3" />
                        <span className="tabular-nums">ETA ~{cart.eta_minutes} min</span>
                    </p>
                </div>

                <button
                    type="button"
                    disabled={controlsDisabled || busyDishId !== null}
                    onClick={() => void handleClear()}
                    onBlur={() => setConfirmClear(false)}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${confirmClear
                            ? "bg-brand text-white hover:bg-brand-hover"
                            : "text-ink-dim hover:bg-surface-elev hover:text-ink"
                        }`}
                >
                    {clearing ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                        <Trash2 className="h-3 w-3" />
                    )}
                    {confirmClear ? "Confirm?" : "Clear"}
                </button>
            </div>

            {/* Cart Items */}
            <div className="space-y-2">
                {cart.items.map((item) => {
                    const itemBusy = busyDishId === item.dish_id;
                    const normalizedVeg = (item.veg_type ?? "").toLowerCase();
                    const isNonVeg = normalizedVeg.includes("non");
                    const isEgg = normalizedVeg.includes("egg");
                    const dotBorder = isNonVeg
                        ? "border-red-700"
                        : isEgg
                            ? "border-amber-600"
                            : "border-safe";
                    const dotFill = isNonVeg
                        ? "bg-red-700"
                        : isEgg
                            ? "bg-amber-600"
                            : "bg-safe";

                    return (
                        <div
                            key={item.dish_id}
                            className={`space-y-2.5 rounded-2xl border p-3.5 transition ${item.is_safe
                                    ? "genie-card-shadow border-black/[0.04] bg-white"
                                    : "border-warn/35 bg-amber-50/70"
                                }`}
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="flex min-w-0 items-start gap-2">
                                    <span
                                        title={
                                            isNonVeg
                                                ? "Non-Veg"
                                                : isEgg
                                                    ? "Eggetarian"
                                                    : "Vegetarian"
                                        }
                                        className={`mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${dotBorder}`}
                                    >
                                        <span className={`h-1.5 w-1.5 rounded-full ${dotFill}`} />
                                    </span>

                                    <div className="min-w-0">
                                        <p className="truncate text-[13.5px] font-semibold text-ink">
                                            {item.name}
                                        </p>
                                        <p className="text-[11px] text-ink-dim">
                                            <span className="font-mono">{item.dish_id}</span> · Spice{" "}
                                            {item.spice_level}/5 · {formatINR(item.unit_price)}
                                        </p>
                                    </div>
                                </div>

                                <p className="shrink-0 font-display text-sm font-bold text-ink tabular-nums">
                                    {formatINR(item.line_total)}
                                </p>
                            </div>

                            {!item.is_safe && (
                                <div className="flex items-start gap-1.5 rounded-xl border border-warn/25 bg-white/80 px-2.5 py-1.5 text-[11px] text-warn">
                                    <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
                                    <span>Blocked: {item.unsafe_reasons.join(", ")}</span>
                                </div>
                            )}

                            <div className="flex items-center justify-between pt-0.5">
                                <div className="inline-flex items-center rounded-full border border-line bg-surface-elev p-0.5">
                                    <button
                                        type="button"
                                        aria-label={`Decrease quantity of ${item.name}`}
                                        disabled={controlsDisabled || itemBusy}
                                        onClick={() =>
                                            void handleQtyChange(item.dish_id, item.quantity - 1)
                                        }
                                        className="flex h-6 w-6 items-center justify-center rounded-full text-ink-muted transition hover:bg-white hover:text-ink disabled:opacity-40"
                                    >
                                        <Minus className="h-3 w-3" />
                                    </button>
                                    <span className="min-w-[26px] text-center text-xs font-semibold text-ink tabular-nums">
                                        {itemBusy ? (
                                            <Loader2 className="mx-auto h-3 w-3 animate-spin text-brand" />
                                        ) : (
                                            item.quantity
                                        )}
                                    </span>
                                    <button
                                        type="button"
                                        aria-label={`Increase quantity of ${item.name}`}
                                        disabled={controlsDisabled || itemBusy}
                                        onClick={() =>
                                            void handleQtyChange(item.dish_id, item.quantity + 1)
                                        }
                                        className="flex h-6 w-6 items-center justify-center rounded-full text-ink-muted transition hover:bg-white hover:text-ink disabled:opacity-40"
                                    >
                                        <Plus className="h-3 w-3" />
                                    </button>
                                </div>

                                <button
                                    type="button"
                                    aria-label={`Remove ${item.name}`}
                                    disabled={controlsDisabled || itemBusy}
                                    onClick={() => void handleRemove(item.dish_id)}
                                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-ink-dim transition hover:bg-surface-elev hover:text-brand disabled:opacity-40"
                                >
                                    <Trash2 className="h-3 w-3" />
                                    Remove
                                </button>
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Totals, Budget & Two-Step Checkout */}
            <div className="genie-card-shadow space-y-3 rounded-2xl border border-black/[0.04] bg-white p-3.5">
                <div className="flex items-baseline justify-between">
                    <span className="text-xs font-medium text-ink-muted">
                        Total ({cart.item_count} {cart.item_count === 1 ? "item" : "items"})
                    </span>
                    <span className="font-display text-xl font-extrabold tracking-tight text-ink tabular-nums">
                        {formatINR(cart.total_amount)}
                    </span>
                </div>

                {/* Budget Progress */}
                <div className="space-y-1.5">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-elev">
                        <div
                            className={`h-full rounded-full transition-all ${overBudget ? "bg-brand" : "bg-safe"
                                }`}
                            style={{ width: `${budgetPct}%` }}
                        />
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                        <span className={`font-medium ${overBudget ? "text-brand" : "text-safe"}`}>
                            {overBudget
                                ? `${formatINR(cart.total_amount - budgetCap)} over your budget`
                                : `${formatINR(budgetCap - cart.total_amount)} left in budget`}
                        </span>
                        <span className="text-ink-dim tabular-nums">
                            {formatINR(budgetCap)} cap
                        </span>
                    </div>
                </div>

                {isHighValue && !preview && (
                    <div className="flex items-start gap-2 rounded-xl border border-brand/20 bg-brand-muted px-3 py-2 text-[11px] leading-snug text-brand">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            Above ₹2,000 — two separate confirmations are required before placing.
                        </span>
                    </div>
                )}

                {(hasUnsafeItem || isClosed) && (
                    <div className="flex items-start gap-2 rounded-xl border border-warn/30 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-warn">
                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            {isClosed
                                ? "This restaurant is closed right now. Clear bag or switch via Genie."
                                : "Remove unsafe item(s) before generating an order preview."}
                        </span>
                    </div>
                )}

                {error && (
                    <div className="flex items-start gap-2 rounded-xl border border-warn/30 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-warn">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}

                {!preview ? (
                    <button
                        type="button"
                        disabled={controlsDisabled || busyDishId !== null || hasUnsafeItem || isClosed}
                        onClick={() => void handlePreview()}
                        className="flex w-full items-center justify-center gap-2 rounded-full bg-ink py-2.5 text-sm font-semibold text-white transition hover:bg-black/85 disabled:cursor-not-allowed disabled:bg-black/15 disabled:text-ink-dim"
                    >
                        {previewBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                        <span className="tabular-nums">
                            Preview Order · {formatINR(cart.total_amount)}
                        </span>
                    </button>
                ) : (
                    <div
                        ref={previewBoxRef}
                        className={`overflow-hidden rounded-2xl border bg-canvas ${preview.requires_high_value_confirmation
                                ? "border-brand/35"
                                : "border-line-strong"
                            }`}
                    >
                        {preview.requires_high_value_confirmation && (
                            <div className="h-1 w-full bg-brand" />
                        )}
                        <div className="space-y-2.5 p-3">
                            <div className="flex items-center justify-between">
                                <span className="font-display text-[11px] font-bold uppercase tracking-wider text-ink">
                                    Order Preview
                                </span>
                                <button
                                    type="button"
                                    onClick={resetCheckout}
                                    disabled={placing}
                                    aria-label="Close preview"
                                    className="rounded-full p-1 text-ink-dim transition hover:bg-surface-elev hover:text-ink"
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            </div>

                            <div className="space-y-1.5 text-xs">
                                <div className="flex items-center justify-between gap-2 text-ink-muted">
                                    <span>Confirmation ID</span>
                                    <span className="rounded-md bg-white px-2 py-0.5 font-mono text-[10.5px] font-medium text-ink shadow-xs">
                                        {preview.confirmation_id}
                                    </span>
                                </div>
                                <div className="flex items-center justify-between text-ink-muted">
                                    <span>Total · ETA</span>
                                    <span className="font-semibold text-ink tabular-nums">
                                        {formatINR(preview.total_amount)} · ~{preview.eta_minutes} min
                                    </span>
                                </div>
                                <div className="flex items-start gap-1.5 rounded-xl bg-white px-2.5 py-2 text-[11px] text-ink-muted">
                                    <Lock className="mt-0.5 h-3 w-3 shrink-0 text-brand" />
                                    <MapPin className="mt-0.5 h-3 w-3 shrink-0 text-ink-dim" />
                                    <span>{preview.delivery_address || user.address}</span>
                                </div>
                            </div>

                            {preview.requires_high_value_confirmation && (
                                <div
                                    className={`rounded-xl border px-2.5 py-2 text-[11px] leading-snug ${hvStep === 1
                                            ? "border-brand/30 bg-brand-muted text-brand"
                                            : "border-warn/30 bg-amber-50 text-warn"
                                        }`}
                                >
                                    {hvStep === 0 ? (
                                        <>
                                            <strong>
                                                High-value order (above {formatINR(hvThreshold)}).
                                            </strong>{" "}
                                            Step 1 of 2: review the {formatINR(preview.total_amount)}{" "}
                                            total before confirming.
                                        </>
                                    ) : (
                                        <>
                                            <strong>Final confirmation (Step 2 of 2).</strong> Tap
                                            below to place {formatINR(preview.total_amount)} locked
                                            to {preview.delivery_address || user.address}.
                                        </>
                                    )}
                                </div>
                            )}

                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    disabled={placing}
                                    onClick={resetCheckout}
                                    className="rounded-full border border-line-strong bg-white px-3.5 py-2 text-xs font-semibold text-ink transition hover:bg-surface-elev disabled:opacity-50"
                                >
                                    Back
                                </button>
                                <button
                                    type="button"
                                    disabled={placing}
                                    onClick={() => void handlePlaceOrder()}
                                    className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-2 text-xs font-semibold text-white transition disabled:opacity-60 ${preview.requires_high_value_confirmation && hvStep === 1
                                            ? "bg-brand hover:bg-brand-hover"
                                            : "bg-ink hover:bg-black/85"
                                        }`}
                                >
                                    {placing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                                    <span className="tabular-nums">
                                        {preview.requires_high_value_confirmation
                                            ? hvStep === 0
                                                ? `Continue (1/2) · ${formatINR(preview.total_amount)}`
                                                : `Place Order (2/2) · ${formatINR(preview.total_amount)}`
                                            : `Place Order · ${formatINR(preview.total_amount)}`}
                                    </span>
                                </button>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}