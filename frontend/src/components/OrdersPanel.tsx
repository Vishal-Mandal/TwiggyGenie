import { useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    Clock,
    Loader2,
    MapPin,
    PackageCheck,
    Radio,
    XCircle,
} from "lucide-react";
import { ApiError, cancelOrder } from "../lib/api";
import type { OrderSummary } from "../types";

const ORDER_STEPS = [
    { key: "PLACED", label: "Placed" },
    { key: "PREPARING", label: "Preparing" },
    { key: "OUT_FOR_DELIVERY", label: "On the way" },
    { key: "DELIVERED", label: "Delivered" },
] as const;

const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

function formatINR(amount: number): string {
    return `₹${amount.toLocaleString("en-IN")}`;
}

function formatISTTime(raw?: string): string | null {
    if (!raw) return null;
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return null;
    try {
        return new Intl.DateTimeFormat("en-IN", {
            timeZone: "Asia/Kolkata",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
        }).format(date);
    } catch {
        return null;
    }
}

interface OrdersPanelProps {
    token: string;
    orders: OrderSummary[];
    streamStatus: "idle" | "live" | "polling";
    onOrderUpdated: () => void;
}

export default function OrdersPanel({
    token,
    orders,
    streamStatus,
    onOrderUpdated,
}: OrdersPanelProps) {
    const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
    const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
    const [cancellingId, setCancellingId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    function toggleExpand(orderId: string, defaultOpen: boolean) {
        setExpandedIds((prev) => ({
            ...prev,
            [orderId]: !(prev[orderId] ?? defaultOpen),
        }));
    }

    async function handleCancel(orderId: string) {
        if (confirmCancelId !== orderId) {
            setConfirmCancelId(orderId);
            setError(null);
            return;
        }
        setCancellingId(orderId);
        setError(null);
        try {
            await cancelOrder(token, orderId);
            setConfirmCancelId(null);
            onOrderUpdated();
        } catch (err) {
            setError(
                err instanceof ApiError ? err.message : "Could not cancel order.",
            );
            setConfirmCancelId(null);
        } finally {
            setCancellingId(null);
        }
    }

    if (orders.length === 0) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
                <div className="genie-pill-shadow flex h-12 w-12 items-center justify-center rounded-full border border-black/[0.04] bg-white">
                    <PackageCheck className="h-5 w-5 text-brand" />
                </div>
                <div className="space-y-1">
                    <p className="font-display text-sm font-bold tracking-tight text-ink">
                        No orders yet
                    </p>
                    <p className="max-w-[230px] text-xs leading-relaxed text-ink-muted">
                        Placed orders track live here every ~15 seconds from Placed to
                        Delivered.
                    </p>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-3">
            {streamStatus !== "idle" && (
                <div className="flex items-center justify-between rounded-full border border-line bg-surface-elev px-3 py-1.5 text-[11px]">
                    <span className="flex items-center gap-1.5 font-medium text-ink-muted">
                        <Radio
                            className={`h-3 w-3 ${streamStatus === "live"
                                    ? "animate-pulse text-safe"
                                    : "text-warn"
                                }`}
                        />
                        {streamStatus === "live"
                            ? "Live updates connected"
                            : "Auto-syncing every 5s"}
                    </span>
                    <span className="font-mono text-[10px] text-ink-dim">~15s/step</span>
                </div>
            )}

            {error && (
                <div className="flex items-start gap-2 rounded-xl border border-warn/30 bg-amber-50 px-3 py-2 text-[11px] text-warn">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{error}</span>
                </div>
            )}

            <div className="space-y-2.5">
                {orders.map((order, idx) => {
                    const isCancelled = order.status === "CANCELLED";
                    const isDelivered = order.status === "DELIVERED";
                    const isTerminal = TERMINAL_STATUSES.has(order.status);
                    const defaultOpen = idx === 0 && !isTerminal;
                    const isOpen = expandedIds[order.order_id] ?? defaultOpen;

                    const historyMap = new Map<string, string>();
                    for (const step of order.status_history ?? []) {
                        historyMap.set(step.status, step.timestamp);
                    }

                    const exactIdx = ORDER_STEPS.findIndex((s) => s.key === order.status);
                    const currentIdx =
                        exactIdx >= 0
                            ? exactIdx
                            : ORDER_STEPS.reduce(
                                (max, s, sIdx) => (historyMap.has(s.key) ? sIdx : max),
                                0,
                            );

                    return (
                        <div
                            key={order.order_id}
                            className={`genie-card-shadow space-y-3 rounded-2xl border bg-white p-3.5 ${!isTerminal ? "border-brand/30" : "border-black/[0.04]"
                                }`}
                        >
                            {/* Order Header */}
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-mono text-xs font-semibold text-ink">
                                            {order.order_id}
                                        </span>
                                        <span
                                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${isDelivered
                                                    ? "bg-green-50 text-safe"
                                                    : isCancelled
                                                        ? "bg-surface-elev text-ink-dim"
                                                        : "bg-brand-muted text-brand"
                                                }`}
                                        >
                                            {order.status.replace(/_/g, " ")}
                                        </span>
                                    </div>
                                    <p className="mt-0.5 truncate text-xs text-ink-muted">
                                        {order.restaurant_name} ·{" "}
                                        <strong className="font-semibold text-ink tabular-nums">
                                            {formatINR(order.total_amount)}
                                        </strong>
                                    </p>
                                </div>

                                {!isTerminal && (
                                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-elev px-2 py-0.5 text-[11px] font-medium text-ink tabular-nums">
                                        <Clock className="h-3 w-3 text-brand" />~
                                        {order.estimated_remaining_minutes}m
                                    </span>
                                )}
                            </div>

                            {/* Live Progress Timeline */}
                            {isCancelled ? (
                                <div className="flex items-center gap-2 rounded-xl bg-surface-elev px-3 py-2 text-[11px] text-ink-dim">
                                    <XCircle className="h-3.5 w-3.5 shrink-0" />
                                    <span>
                                        Order cancelled
                                        {formatISTTime(historyMap.get("CANCELLED"))
                                            ? ` at ${formatISTTime(historyMap.get("CANCELLED"))} IST`
                                            : ""}
                                    </span>
                                </div>
                            ) : (
                                <div className="space-y-2 rounded-xl bg-surface-elev p-3">
                                    <div className="grid grid-cols-4 gap-1.5">
                                        {ORDER_STEPS.map((step, sIdx) => {
                                            const reached = sIdx <= currentIdx;
                                            const isCurrent = sIdx === currentIdx && !isDelivered;
                                            const ts = formatISTTime(historyMap.get(step.key));
                                            return (
                                                <div key={step.key} className="space-y-1">
                                                    <div
                                                        className={`h-1.5 rounded-full transition-all ${reached
                                                                ? isDelivered
                                                                    ? "bg-safe"
                                                                    : isCurrent
                                                                        ? "animate-pulse bg-brand"
                                                                        : "bg-brand"
                                                                : "bg-black/10"
                                                            }`}
                                                    />
                                                    <p
                                                        className={`text-[10px] font-medium leading-tight ${reached ? "text-ink" : "text-ink-dim"
                                                            }`}
                                                    >
                                                        {step.label}
                                                    </p>
                                                    {ts && (
                                                        <p className="font-mono text-[9px] text-ink-dim tabular-nums">
                                                            {ts}
                                                        </p>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                    {isDelivered && (
                                        <div className="flex items-center gap-1.5 pt-0.5 text-[11px] font-medium text-safe">
                                            <CheckCircle2 className="h-3.5 w-3.5" />
                                            Delivered to your locked address
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Expandable Items & Locked Address */}
                            <div className="space-y-2">
                                <button
                                    type="button"
                                    onClick={() => toggleExpand(order.order_id, defaultOpen)}
                                    className="flex w-full items-center justify-between text-[11px] font-medium text-ink-muted transition hover:text-ink"
                                >
                                    <span>
                                        {order.items?.length ?? 0}{" "}
                                        {(order.items?.length ?? 0) === 1 ? "item" : "items"}
                                    </span>
                                    {isOpen ? (
                                        <ChevronDown className="h-3.5 w-3.5" />
                                    ) : (
                                        <ChevronRight className="h-3.5 w-3.5" />
                                    )}
                                </button>

                                {isOpen && (
                                    <div className="space-y-1.5 rounded-xl border border-line bg-canvas p-2.5 text-[11px]">
                                        {(order.items ?? []).map((it) => (
                                            <div
                                                key={it.dish_id}
                                                className="flex items-center justify-between gap-2 text-ink-muted"
                                            >
                                                <span className="truncate">
                                                    {it.quantity}x {it.name}
                                                </span>
                                                {it.line_total !== undefined && (
                                                    <span className="shrink-0 font-mono text-ink tabular-nums">
                                                        {formatINR(it.line_total)}
                                                    </span>
                                                )}
                                            </div>
                                        ))}
                                        <div className="flex items-start gap-1.5 border-t border-line pt-1.5 text-ink-dim">
                                            <MapPin className="mt-0.5 h-3 w-3 shrink-0 text-brand" />
                                            <span>{order.delivery_address}</span>
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Cancel Gate */}
                            {!isTerminal && order.can_cancel && (
                                <div className="flex items-center justify-end gap-2">
                                    {confirmCancelId === order.order_id && (
                                        <button
                                            type="button"
                                            disabled={cancellingId === order.order_id}
                                            onClick={() => setConfirmCancelId(null)}
                                            className="rounded-full border border-line-strong bg-white px-3 py-1 text-[11px] font-medium text-ink-muted transition hover:text-ink"
                                        >
                                            Keep
                                        </button>
                                    )}
                                    <button
                                        type="button"
                                        disabled={cancellingId === order.order_id}
                                        onClick={() => void handleCancel(order.order_id)}
                                        className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${confirmCancelId === order.order_id
                                                ? "bg-brand text-white hover:bg-brand-hover"
                                                : "border border-line-strong bg-white text-ink-muted hover:border-brand/40 hover:text-brand"
                                            }`}
                                    >
                                        {cancellingId === order.order_id && (
                                            <Loader2 className="h-3 w-3 animate-spin" />
                                        )}
                                        {confirmCancelId === order.order_id
                                            ? "Confirm cancel?"
                                            : "Cancel Order"}
                                    </button>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}