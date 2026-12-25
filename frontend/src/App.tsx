import { useCallback, useEffect, useState } from "react";
import {
    Loader2,
    Lock,
    MapPin,
    Menu,
    PackageCheck,
    ShoppingBag,
    Wifi,
    WifiOff,
    X,
} from "lucide-react";
import AuthModal from "./components/AuthModal";
import CartPanel from "./components/CartPanel";
import ChatPanel from "./components/ChatPanel";
import OrdersPanel from "./components/OrdersPanel";
import ProfileDrawer from "./components/ProfileDrawer";
import {
    ApiError,
    checkHealth,
    fetchCart,
    fetchOrders,
    fetchProfile,
    getStoredToken,
    setStoredSessionId,
    setStoredToken,
    streamOrders,
} from "./lib/api";
import type { AuthSession, CartState, OrderSummary, UserProfile } from "./types";

type HealthState = "loading" | "ok" | "error";
type RightTab = "cart" | "orders";

const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

const STATUS_RANK: Record<string, number> = {
    PLACED: 1,
    ACCEPTED: 2,
    PREPARING: 3,
    OUT_FOR_DELIVERY: 4,
    DELIVERED: 5,
    CANCELLED: 5,
};

function mergeOrderList(
    prev: OrderSummary[],
    incoming: OrderSummary[],
): OrderSummary[] {
    const prevById = new Map(prev.map((o) => [o.order_id, o]));
    return incoming.map((nextOrder) => {
        const existing = prevById.get(nextOrder.order_id);
        if (!existing) return nextOrder;
        const prevRank = STATUS_RANK[existing.status] ?? 0;
        const nextRank = STATUS_RANK[nextOrder.status] ?? 0;
        return nextRank < prevRank ? existing : nextOrder;
    });
}

export default function App() {
    const [health, setHealth] = useState<HealthState>("loading");
    const [modelName, setModelName] = useState<string | null>(null);

    const [token, setToken] = useState<string | null>(() => getStoredToken());
    const [user, setUser] = useState<UserProfile | null>(null);
    const [bootingAuth, setBootingAuth] = useState<boolean>(() =>
        Boolean(getStoredToken()),
    );
    const [profileOpen, setProfileOpen] = useState(false);

    const [cart, setCart] = useState<CartState | null>(null);
    const [orders, setOrders] = useState<OrderSummary[]>([]);
    const [orderStreamStatus, setOrderStreamStatus] = useState<
        "idle" | "live" | "polling"
    >("idle");

    const [rightTab, setRightTab] = useState<RightTab>("cart");
    const [desktopRailOpen, setDesktopRailOpen] = useState(true);
    const [mobileSheetOpen, setMobileSheetOpen] = useState(false);

    const activeOrderCount = orders.filter(
        (o) => !TERMINAL_STATUSES.has(o.status),
    ).length;

    useEffect(() => {
        let active = true;
        checkHealth()
            .then((data) => {
                if (!active) return;
                setHealth("ok");
                setModelName(data.model ?? null);
            })
            .catch(() => {
                if (!active) return;
                setHealth("error");
            });
        return () => {
            active = false;
        };
    }, []);

    const refreshCommerce = useCallback(async (authToken: string) => {
        const [nextCart, nextOrders] = await Promise.all([
            fetchCart(authToken),
            fetchOrders(authToken),
        ]);
        setCart(nextCart);
        setOrders(nextOrders);
    }, []);

    // Rehydrate saved JWT on page load
    useEffect(() => {
        if (!token || user) {
            setBootingAuth(false);
            return;
        }

        let active = true;
        setBootingAuth(true);
        fetchProfile(token)
            .then(async (profile) => {
                if (!active) return;
                setUser(profile);
                await refreshCommerce(token);
            })
            .catch((err) => {
                if (!active) return;
                if (err instanceof ApiError && err.status === 401) {
                    setStoredToken(null);
                    setStoredSessionId(null);
                    setToken(null);
                    setUser(null);
                }
            })
            .finally(() => {
                if (active) setBootingAuth(false);
            });

        return () => {
            active = false;
        };
    }, [token, user, refreshCommerce]);

    // Live order tracking via /api/orders/stream with 5s fallback + 10s safety-net sync while orders are active
    useEffect(() => {
        if (!token || !user || activeOrderCount === 0) {
            setOrderStreamStatus("idle");
            return;
        }

        let active = true;
        let pollTimer: number | null = null;
        let safetyTimer: number | null = null;
        let retryTimer: number | null = null;
        let currentController: AbortController | null = null;

        const syncOrders = () => {
            void fetchOrders(token)
                .then((list) => {
                    if (active) setOrders((prev) => mergeOrderList(prev, list));
                })
                .catch(() => undefined);
        };

        const startPolling = () => {
            if (pollTimer !== null) return;
            setOrderStreamStatus("polling");
            pollTimer = window.setInterval(syncOrders, 5000);
        };

        const stopPolling = () => {
            if (pollTimer !== null) {
                window.clearInterval(pollTimer);
                pollTimer = null;
            }
        };

        const handleVisibility = () => {
            if (document.visibilityState === "visible") syncOrders();
        };
        const handleFocus = () => {
            syncOrders();
        };

        document.addEventListener("visibilitychange", handleVisibility);
        window.addEventListener("focus", handleFocus);

        // Safety net if SSE stays open silently or sends a stale cached payload
        safetyTimer = window.setInterval(() => {
            if (pollTimer === null) syncOrders();
        }, 10000);

        const connect = () => {
            if (!active) return;
            const controller = new AbortController();
            currentController = controller;

            void streamOrders({
                token,
                signal: controller.signal,
                onOpen: () => {
                    if (!active) return;
                    stopPolling();
                    setOrderStreamStatus("live");
                },
                onEvent: (_eventName, data) => {
                    if (!active) return;
                    if (data && typeof data === "object") {
                        const payload = data as Record<string, unknown>;
                        if (Array.isArray(payload.orders)) {
                            setOrders((prev) =>
                                mergeOrderList(prev, payload.orders as OrderSummary[]),
                            );
                            return;
                        }
                        if (payload.order && typeof payload.order === "object") {
                            const updated = payload.order as OrderSummary;
                            if (updated.order_id) {
                                setOrders((prev) => {
                                    const idx = prev.findIndex((o) => o.order_id === updated.order_id);
                                    if (idx === -1) return [updated, ...prev];
                                    const prevRank = STATUS_RANK[prev[idx].status] ?? 0;
                                    const nextRank = STATUS_RANK[updated.status] ?? 0;
                                    if (nextRank < prevRank) return prev;
                                    const next = [...prev];
                                    next[idx] = updated;
                                    return next;
                                });
                                return;
                            }
                        }
                        if (
                            typeof payload.order_id === "string" &&
                            typeof payload.status === "string"
                        ) {
                            const nextStatus = payload.status;
                            setOrders((prev) =>
                                prev.map((o) => {
                                    if (o.order_id !== payload.order_id) return o;
                                    const prevRank = STATUS_RANK[o.status] ?? 0;
                                    const nextRank = STATUS_RANK[nextStatus] ?? 0;
                                    return nextRank < prevRank ? o : { ...o, status: nextStatus };
                                }),
                            );
                            syncOrders();
                            return;
                        }
                    }
                    syncOrders();
                },
            })
                .then(() => {
                    if (!active) return;
                    startPolling();
                    retryTimer = window.setTimeout(connect, 4000);
                })
                .catch((err) => {
                    if (!active) return;
                    if (err instanceof DOMException && err.name === "AbortError") return;
                    startPolling();
                    retryTimer = window.setTimeout(connect, 5000);
                });
        };

        connect();

        return () => {
            active = false;
            currentController?.abort();
            stopPolling();
            if (safetyTimer !== null) window.clearInterval(safetyTimer);
            if (retryTimer !== null) window.clearTimeout(retryTimer);
            document.removeEventListener("visibilitychange", handleVisibility);
            window.removeEventListener("focus", handleFocus);
        };
    }, [token, user, activeOrderCount]);

    function handleAuthenticated(session: AuthSession) {
        setStoredToken(session.token);
        setStoredSessionId(null);
        setToken(session.token);
        setUser(session.user);
        setCart(null);
        setOrders([]);
        setMobileSheetOpen(false);
        void refreshCommerce(session.token).catch(() => undefined);
    }

    function handleSignOut() {
        setStoredToken(null);
        setStoredSessionId(null);
        setToken(null);
        setUser(null);
        setCart(null);
        setOrders([]);
        setProfileOpen(false);
        setMobileSheetOpen(false);
    }

    const openRailTab = useCallback((tab: RightTab) => {
        if (window.innerWidth >= 1024) {
            if (desktopRailOpen && rightTab === tab) {
                setDesktopRailOpen(false);
                return;
            }
            setRightTab(tab);
            setDesktopRailOpen(true);
        } else {
            setRightTab(tab);
            setMobileSheetOpen(true);
        }
    }, [desktopRailOpen, rightTab]);

    const openCartExplicit = useCallback(() => {
        setRightTab("cart");
        if (window.innerWidth >= 1024) {
            setDesktopRailOpen(true);
        } else {
            setMobileSheetOpen(true);
        }
    }, []);

    const handleOrderUpdate = useCallback(
        (_orderId: string, _status: string, _order?: OrderSummary) => {
            setRightTab("orders");
            if (window.innerWidth >= 1024) {
                setDesktopRailOpen(true);
            }
            if (token) {
                void fetchOrders(token).then(setOrders).catch(() => undefined);
            }
        },
        [token],
    );

    const handleOrderPlaced = useCallback(
        (order: OrderSummary) => {
            setOrders((prev) => [
                order,
                ...prev.filter((o) => o.order_id !== order.order_id),
            ]);
            setRightTab("orders");
            if (token) {
                void refreshCommerce(token).catch(() => undefined);
            }
        },
        [token, refreshCommerce],
    );

    const bagCount = cart?.item_count ?? 0;

    return (
        <div className="genie-ambient flex h-dvh overflow-hidden text-ink">
            {bootingAuth ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-sm text-ink-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-brand" />
                    Restoring session…
                </div>
            ) : !user || !token ? (
                <AuthModal onAuthenticated={handleAuthenticated} />
            ) : (
                <>
                    {/* Main Editorial Canvas (Panels 1 & 2) */}
                    <div className="flex min-w-0 flex-1 flex-col">
                        {/* Minimal Floating Top Chrome: 3 circular buttons */}
                        <header className="flex h-16 shrink-0 items-center justify-between px-4 sm:px-6 lg:px-8">
                            <div className="flex items-center gap-3">
                                <button
                                    type="button"
                                    onClick={() => setProfileOpen(true)}
                                    aria-label="Open profile and settings"
                                    className="genie-pill-shadow flex h-10 w-10 items-center justify-center rounded-full border border-black/[0.04] bg-white text-ink transition hover:border-line-strong"
                                >
                                    <Menu className="h-4 w-4" />
                                </button>

                                <div className="flex items-center gap-2">
                                    <span className="font-display text-[17px] font-extrabold tracking-tight text-ink">
                                        Twiggy<span className="text-brand">Genie</span>
                                    </span>
                                    <span
                                        title={
                                            health === "ok"
                                                ? modelName
                                                    ? `API Online · ${modelName}`
                                                    : "API Online"
                                                : health === "error"
                                                    ? "Backend Offline"
                                                    : "Checking API…"
                                        }
                                        className={`hidden items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold sm:inline-flex ${health === "ok"
                                            ? "bg-white/85 text-safe shadow-sm"
                                            : health === "error"
                                                ? "bg-amber-50 text-warn shadow-sm"
                                                : "bg-white/75 text-ink-dim"
                                            }`}
                                    >
                                        {health === "loading" && (
                                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                        )}
                                        {health === "ok" && <Wifi className="h-2.5 w-2.5" />}
                                        {health === "error" && <WifiOff className="h-2.5 w-2.5" />}
                                        <span>{health === "ok" ? "Live" : health === "error" ? "Offline" : "…"}</span>
                                    </span>
                                </div>
                            </div>

                            {/* Right Circular Icons: Live Orders + Cart */}
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => openRailTab("orders")}
                                    aria-label="Live orders"
                                    className={`genie-pill-shadow relative flex h-10 w-10 items-center justify-center rounded-full border transition ${(desktopRailOpen && rightTab === "orders")
                                        ? "border-ink/20 bg-ink text-white"
                                        : "border-black/[0.04] bg-white text-ink hover:border-line-strong"
                                        }`}
                                >
                                    <PackageCheck className="h-4 w-4" />
                                    {activeOrderCount > 0 && (
                                        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-safe px-1 text-[9.5px] font-bold text-white ring-2 ring-white">
                                            {activeOrderCount}
                                        </span>
                                    )}
                                </button>

                                <button
                                    type="button"
                                    onClick={() => openRailTab("cart")}
                                    aria-label="Open cart"
                                    className={`genie-pill-shadow relative flex h-10 w-10 items-center justify-center rounded-full border transition ${(desktopRailOpen && rightTab === "cart")
                                        ? "border-ink/20 bg-ink text-white"
                                        : "border-black/[0.04] bg-white text-ink hover:border-line-strong"
                                        }`}
                                >
                                    <ShoppingBag className="h-4 w-4" />
                                    {bagCount > 0 && (
                                        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-brand px-1 text-[9.5px] font-bold text-white ring-2 ring-white">
                                            {bagCount}
                                        </span>
                                    )}
                                </button>
                            </div>
                        </header>

                        <ChatPanel
                            key={user.id}
                            token={token}
                            user={user}
                            onCartUpdate={setCart}
                            onOrderUpdate={handleOrderUpdate}
                            onOpenCart={openCartExplicit}
                        />
                    </div>

                    {/* Desktop Collapsible Right Rail (Cart & G3 Live Orders) */}
                    {desktopRailOpen && (
                        <aside className="hidden w-[364px] shrink-0 flex-col border-l border-line bg-rail/95 backdrop-blur-sm lg:flex">
                            <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2.5">
                                <div className="flex flex-1 rounded-full bg-surface-elev p-1">
                                    <button
                                        type="button"
                                        onClick={() => setRightTab("cart")}
                                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-xs font-semibold transition ${rightTab === "cart"
                                            ? "bg-white text-ink shadow-sm"
                                            : "text-ink-muted hover:text-ink"
                                            }`}
                                    >
                                        <ShoppingBag
                                            className={`h-3.5 w-3.5 ${rightTab === "cart" ? "text-brand" : ""
                                                }`}
                                        />
                                        Cart
                                        {bagCount > 0 && (
                                            <span className="rounded-full bg-brand px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                                                {bagCount}
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setRightTab("orders")}
                                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-xs font-semibold transition ${rightTab === "orders"
                                            ? "bg-white text-ink shadow-sm"
                                            : "text-ink-muted hover:text-ink"
                                            }`}
                                    >
                                        <PackageCheck
                                            className={`h-3.5 w-3.5 ${rightTab === "orders" ? "text-brand" : ""
                                                }`}
                                        />
                                        Orders
                                        {activeOrderCount > 0 && (
                                            <span className="rounded-full bg-safe px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                                                {activeOrderCount}
                                            </span>
                                        )}
                                    </button>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setDesktopRailOpen(false)}
                                    aria-label="Collapse panel"
                                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-ink-dim transition hover:bg-surface-elev hover:text-ink"
                                >
                                    <X className="h-4 w-4" />
                                </button>
                            </div>

                            <div className="flex-1 overflow-y-auto p-4">
                                {rightTab === "cart" ? (
                                    <CartPanel
                                        token={token}
                                        user={user}
                                        cart={cart}
                                        onCartChange={setCart}
                                        onOrderPlaced={handleOrderPlaced}
                                    />
                                ) : (
                                    <OrdersPanel
                                        token={token}
                                        orders={orders}
                                        streamStatus={orderStreamStatus}
                                        onOrderUpdated={() => {
                                            void fetchOrders(token).then(setOrders).catch(() => undefined);
                                        }}
                                    />
                                )}
                            </div>

                            <div className="shrink-0 border-t border-line px-4 py-3">
                                <div className="flex items-center gap-2 text-xs text-ink-muted">
                                    <Lock className="h-3.5 w-3.5 shrink-0 text-brand" />
                                    <MapPin className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                                    <span className="truncate">{user.address}</span>
                                </div>
                            </div>
                        </aside>
                    )}

                    {/* Mobile Slide-Over Sheet for Cart & Orders */}
                    {mobileSheetOpen && (
                        <div className="fixed inset-0 z-40 flex justify-end lg:hidden">
                            <button
                                type="button"
                                aria-label="Close panel backdrop"
                                onClick={() => setMobileSheetOpen(false)}
                                className="flex-1 bg-black/25 backdrop-blur-[1px]"
                            />
                            <div className="flex h-full w-full max-w-[380px] flex-col bg-rail shadow-2xl">
                                <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2.5">
                                    <div className="flex flex-1 rounded-full bg-surface-elev p-1">
                                        <button
                                            type="button"
                                            onClick={() => setRightTab("cart")}
                                            className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-xs font-semibold transition ${rightTab === "cart"
                                                ? "bg-white text-ink shadow-sm"
                                                : "text-ink-muted"
                                                }`}
                                        >
                                            <ShoppingBag className="h-3.5 w-3.5" />
                                            Cart{bagCount > 0 ? ` (${bagCount})` : ""}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setRightTab("orders")}
                                            className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-xs font-semibold transition ${rightTab === "orders"
                                                ? "bg-white text-ink shadow-sm"
                                                : "text-ink-muted"
                                                }`}
                                        >
                                            <PackageCheck className="h-3.5 w-3.5" />
                                            Orders{activeOrderCount > 0 ? ` (${activeOrderCount})` : ""}
                                        </button>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => setMobileSheetOpen(false)}
                                        aria-label="Close panel"
                                        className="flex h-8 w-8 items-center justify-center rounded-full text-ink-dim hover:bg-surface-elev hover:text-ink"
                                    >
                                        <X className="h-4 w-4" />
                                    </button>
                                </div>

                                <div className="flex-1 overflow-y-auto p-4">
                                    {rightTab === "cart" ? (
                                        <CartPanel
                                            token={token}
                                            user={user}
                                            cart={cart}
                                            onCartChange={setCart}
                                            onOrderPlaced={handleOrderPlaced}
                                        />
                                    ) : (
                                        <OrdersPanel
                                            token={token}
                                            orders={orders}
                                            streamStatus={orderStreamStatus}
                                            onOrderUpdated={() => {
                                                void fetchOrders(token).then(setOrders).catch(() => undefined);
                                            }}
                                        />
                                    )}
                                </div>

                                <div className="shrink-0 border-t border-line px-4 py-3">
                                    <div className="flex items-center gap-2 text-xs text-ink-muted">
                                        <Lock className="h-3.5 w-3.5 shrink-0 text-brand" />
                                        <MapPin className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                                        <span className="truncate">{user.address}</span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )}
                </>
            )}

            {profileOpen && user && token && (
                <ProfileDrawer
                    token={token}
                    user={user}
                    onClose={() => setProfileOpen(false)}
                    onUpdated={(updated) => {
                        setUser(updated);
                        void refreshCommerce(token).catch(() => undefined);
                    }}
                    onSignOut={handleSignOut}
                />
            )}
        </div>
    );
}