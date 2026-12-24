import { useEffect, useState, useRef } from "react";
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
            <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface">
                    <ShoppingBag className="h-5 w-5 text-brand" />
                </div>
                <div className="space-y-1">
                    <p className="font-display text-sm font-semibold text-ink">
                        Your bag is empty
                    </p>
                    <p className="max-w-[240px] text-xs leading-relaxed text-ink-muted">
                        Ask Genie to add dishes — items, budget, and checkout gates sync here
                        live via SSE.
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

    return (
        <div className="space-y-3">
            {/* Restaurant Card */}
            <div className="flex items-start justify-between gap-2 rounded-xl border border-line bg-surface p-3">
                <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2">
                        <p className="truncate font-display text-sm font-bold text-ink">
                            {cart.restaurant_name}
                        </p>
                        {isClosed && (
                            <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-warn">
                                Closed
                            </span>
                        )}
                    </div>
                    <p className="flex items-center gap-1.5 text-[11px] text-ink-muted">
                        <span className="font-mono text-ink-dim">{cart.restaurant_id}</span>
                        <span>·</span>
                        <Clock className="h-3 w-3 text-ink-dim" />
                        <span>ETA ~{cart.eta_minutes} min</span>
                    </p>
                </div>

                <button
                    type="button"
                    disabled={controlsDisabled || busyDishId !== null}
                    onClick={() => void handleClear()}
                    onBlur={() => setConfirmClear(false)}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition disabled:opacity-50 ${confirmClear
                        ? "bg-brand text-ink"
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

            {/* Items */}
            <div className="space-y-2">
                {cart.items.map((item) => {
                    const itemBusy = busyDishId === item.dish_id;
                    const isVeg = item.veg_type.toLowerCase() === "veg";
                    return (
                        <div
                            key={item.dish_id}
                            className={`space-y-2 rounded-xl border p-3 ${item.is_safe
                                ? "border-line bg-surface"
                                : "border-warn/50 bg-warn/5"
                                }`}
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className="flex min-w-0 items-start gap-2">
                                    <span
                                        title={isVeg ? "Vegetarian" : "Non-Vegetarian"}
                                        className={`mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${isVeg ? "border-safe" : "border-brand"
                                            }`}
                                    >
                                        <span
                                            className={`h-1.5 w-1.5 rounded-full ${isVeg ? "bg-safe" : "bg-brand"
                                                }`}
                                        />
                                    </span>

                                    <div className="min-w-0">
                                        <p className="truncate text-sm font-medium text-ink">
                                            {item.name}
                                        </p>
                                        <p className="text-[11px] text-ink-dim">
                                            <span className="font-mono">{item.dish_id}</span> · Spice{" "}
                                            {item.spice_level}/5 · ₹{item.unit_price}
                                        </p>
                                    </div>
                                </div>

                                <p className="shrink-0 font-display text-sm font-bold text-ink">
                                    ₹{item.line_total}
                                </p>
                            </div>

                            {!item.is_safe && (
                                <div className="flex items-start gap-1.5 rounded-lg border border-warn/40 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
                                    <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
                                    <span>Blocked: {item.unsafe_reasons.join(", ")}</span>
                                </div>
                            )}

                            <div className="flex items-center justify-between pt-0.5">
                                <div className="inline-flex items-center rounded-lg border border-line bg-canvas p-0.5">
                                    <button
                                        type="button"
                                        aria-label={`Decrease quantity of ${item.name}`}
                                        disabled={controlsDisabled || itemBusy}
                                        onClick={() =>
                                            void handleQtyChange(item.dish_id, item.quantity - 1)
                                        }
                                        className="flex h-6 w-6 items-center justify-center rounded-md text-ink-muted transition hover:bg-surface-elev hover:text-ink disabled:opacity-40"
                                    >
                                        <Minus className="h-3 w-3" />
                                    </button>
                                    <span className="min-w-[26px] text-center text-xs font-semibold text-ink">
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
                                        className="flex h-6 w-6 items-center justify-center rounded-md text-ink-muted transition hover:bg-surface-elev hover:text-ink disabled:opacity-40"
                                    >
                                        <Plus className="h-3 w-3" />
                                    </button>
                                </div>

                                <button
                                    type="button"
                                    aria-label={`Remove ${item.name}`}
                                    disabled={controlsDisabled || itemBusy}
                                    onClick={() => void handleRemove(item.dish_id)}
                                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-ink-dim transition hover:bg-surface-elev hover:text-brand disabled:opacity-40"
                                >
                                    <Trash2 className="h-3 w-3" />
                                    Remove
                                </button>
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Totals & Budget */}
            <div className="space-y-3 rounded-xl border border-line bg-surface p-3">
                <div className="flex items-center justify-between text-sm">
                    <span className="text-ink-muted">
                        Total ({cart.item_count} {cart.item_count === 1 ? "item" : "items"})
                    </span>
                    <span className="font-display text-base font-bold text-ink">
                        ₹{cart.total_amount}
                    </span>
                </div>

                {/* Budget Bar */}
                <div className="space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-canvas">
                        <div
                            className={`h-full rounded-full transition-all ${overBudget ? "bg-warn" : "bg-safe"
                                }`}
                            style={{ width: `${budgetPct}%` }}
                        />
                    </div>
                    <div className="flex items-center justify-between text-[11px]">
                        <span className={overBudget ? "text-warn" : "text-safe"}>
                            {overBudget
                                ? `₹${cart.total_amount - budgetCap} over your budget`
                                : `₹${budgetCap - cart.total_amount} left in budget`}
                        </span>
                        <span className="text-ink-dim">₹{budgetCap} cap</span>
                    </div>
                </div>

                {isHighValue && !preview && (
                    <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            Above ₹2,000 — two separate confirmations are required before placing.
                        </span>
                    </div>
                )}

                {(hasUnsafeItem || isClosed) && (
                    <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            {isClosed
                                ? "This restaurant is closed right now. Clear bag or switch via Genie."
                                : "Remove unsafe item(s) before generating an order preview."}
                        </span>
                    </div>
                )}

                {error && (
                    <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-2 text-[11px] text-warn">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}

                {!preview ? (
                    <button
                        type="button"
                        disabled={controlsDisabled || busyDishId !== null || hasUnsafeItem || isClosed}
                        onClick={() => void handlePreview()}
                        className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand py-2.5 text-sm font-semibold text-ink transition hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {previewBusy && <Loader2 className="h-4 w-4 animate-spin" />}
                        Preview Order · ₹{cart.total_amount}
                    </button>
                ) : (
                    <div ref={previewBoxRef} className="space-y-2.5 rounded-xl border border-brand/40 bg-canvas p-3">
                        <div className="flex items-center justify-between">
                            <span className="font-display text-xs font-bold uppercase tracking-wider text-brand">
                                Order Preview
                            </span>
                            <button
                                type="button"
                                onClick={resetCheckout}
                                disabled={placing}
                                aria-label="Close preview"
                                className="rounded p-0.5 text-ink-dim hover:bg-surface-elev hover:text-ink"
                            >
                                <X className="h-3.5 w-3.5" />
                            </button>
                        </div>

                        <div className="space-y-1.5 text-xs">
                            <div className="flex items-center justify-between text-ink-muted">
                                <span>Confirmation ID</span>
                                <span className="font-mono text-[11px] text-ink">
                                    {preview.confirmation_id}
                                </span>
                            </div>
                            <div className="flex items-center justify-between text-ink-muted">
                                <span>Total · ETA</span>
                                <span className="font-semibold text-ink">
                                    ₹{preview.total_amount} · ~{preview.eta_minutes} min
                                </span>
                            </div>
                            <div className="flex items-start gap-1.5 pt-0.5 text-[11px] text-ink-muted">
                                <Lock className="mt-0.5 h-3 w-3 shrink-0 text-brand" />
                                <MapPin className="mt-0.5 h-3 w-3 shrink-0 text-ink-dim" />
                                <span>{preview.delivery_address || user.address}</span>
                            </div>
                        </div>

                        {preview.requires_high_value_confirmation && (
                            <div className="rounded-lg border border-warn/50 bg-warn/10 px-2.5 py-2 text-[11px] leading-snug text-warn">
                                {hvStep === 0 ? (
                                    <>
                                        <strong>High-value order (above ₹2,000).</strong> Step 1 of 2:
                                        review the ₹{preview.total_amount} total before confirming.
                                    </>
                                ) : (
                                    <>
                                        <strong>Final confirmation (Step 2 of 2).</strong> Click below
                                        to place ₹{preview.total_amount} locked to{" "}
                                        {preview.delivery_address || user.address}.
                                    </>
                                )}
                            </div>
                        )}

                        <div className="flex gap-2">
                            <button
                                type="button"
                                disabled={placing}
                                onClick={resetCheckout}
                                className="rounded-xl border border-line bg-surface px-3 py-2 text-xs font-semibold text-ink-muted transition hover:text-ink disabled:opacity-50"
                            >
                                Back
                            </button>
                            <button
                                type="button"
                                disabled={placing}
                                onClick={() => void handlePlaceOrder()}
                                className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-semibold transition disabled:opacity-60 ${preview.requires_high_value_confirmation && hvStep === 1
                                    ? "bg-warn text-black hover:bg-warn/90"
                                    : "bg-brand text-ink hover:bg-brand-hover"
                                    }`}
                            >
                                {placing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                                {preview.requires_high_value_confirmation
                                    ? hvStep === 0
                                        ? `Continue (1/2) · ₹${preview.total_amount}`
                                        : `Place Order (2/2) · ₹${preview.total_amount}`
                                    : `Place Order · ₹${preview.total_amount}`}
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}