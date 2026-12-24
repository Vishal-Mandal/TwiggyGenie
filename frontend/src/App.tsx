import { useCallback, useEffect, useState } from "react";
import {
    Loader2,
    Lock,
    MapPin,
    PackageCheck,
    ShoppingBag,
    Sparkles,
    User as UserIcon,
    Wifi,
    WifiOff,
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
type MobileView = "chat" | "rail";

const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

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
    const [mobileView, setMobileView] = useState<MobileView>("chat");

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

    // Live order tracking via /api/orders/stream with 5s fallback polling while orders are active
    useEffect(() => {
        if (!token || !user || activeOrderCount === 0) {
            setOrderStreamStatus("idle");
            return;
        }

        let active = true;
        let pollTimer: number | null = null;
        let retryTimer: number | null = null;
        let currentController: AbortController | null = null;

        const syncOrders = () => {
            void fetchOrders(token)
                .then((list) => {
                    if (active) setOrders(list);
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
                            setOrders(payload.orders as OrderSummary[]);
                            return;
                        }
                        if (payload.order && typeof payload.order === "object") {
                            const updated = payload.order as OrderSummary;
                            if (updated.order_id) {
                                setOrders((prev) => {
                                    const idx = prev.findIndex((o) => o.order_id === updated.order_id);
                                    if (idx === -1) return [updated, ...prev];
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
                            setOrders((prev) =>
                                prev.map((o) =>
                                    o.order_id === payload.order_id
                                        ? { ...o, status: payload.status as string }
                                        : o,
                                ),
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
            if (retryTimer !== null) window.clearTimeout(retryTimer);
        };
    }, [token, user, activeOrderCount]);

    function handleAuthenticated(session: AuthSession) {
        setStoredToken(session.token);
        setStoredSessionId(null);
        setToken(session.token);
        setUser(session.user);
        setCart(null);
        setOrders([]);
        setMobileView("chat");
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
    }

    const handleOrderUpdate = useCallback(
        (_orderId: string, _status: string, _order?: OrderSummary) => {
            setRightTab("orders");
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
        <div className="flex h-dvh flex-col overflow-hidden bg-canvas text-ink">
            {/* Header */}
            <header className="flex h-14 shrink-0 items-center justify-between border-b border-line bg-canvas/95 px-4 backdrop-blur lg:px-6">
                <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand text-ink shadow-[0_0_20px_rgba(229,46,45,0.35)]">
                        <Sparkles className="h-4 w-4" />
                    </div>
                    <div className="flex items-baseline gap-2">
                        <span className="font-display text-lg font-extrabold tracking-tight text-ink">
                            Twiggy<span className="text-brand">Genie</span>
                        </span>
                        <span className="hidden rounded border border-line bg-surface px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-ink-muted sm:inline">
                            AI Ordering
                        </span>
                    </div>
                </div>

                <div className="flex items-center gap-2">
                    {/* API Health */}
                    <div
                        className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${health === "ok"
                            ? "border-safe/30 bg-safe/10 text-safe"
                            : health === "error"
                                ? "border-warn/40 bg-warn/10 text-warn"
                                : "border-line bg-surface text-ink-muted"
                            }`}
                    >
                        {health === "loading" && <Loader2 className="h-3 w-3 animate-spin" />}
                        {health === "ok" && <Wifi className="h-3 w-3" />}
                        {health === "error" && <WifiOff className="h-3 w-3" />}
                        <span className="hidden md:inline">
                            {health === "ok"
                                ? modelName
                                    ? `API Online · ${modelName}`
                                    : "API Online"
                                : health === "error"
                                    ? "Backend Offline"
                                    : "Checking API…"}
                        </span>
                    </div>

                    {user && (
                        <>
                            {/* Profile Button */}
                            <button
                                type="button"
                                onClick={() => setProfileOpen(true)}
                                className="flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-xs font-medium text-ink transition hover:border-brand/50 hover:bg-surface-elev"
                            >
                                <UserIcon className="h-3.5 w-3.5 text-brand" />
                                <span className="max-w-[96px] truncate">{user.name.split(" ")[0]}</span>
                                <span className="hidden text-ink-dim sm:inline">· {user.city}</span>
                            </button>

                            {/* Mobile Switcher */}
                            <div className="flex rounded-lg border border-line bg-surface p-0.5 lg:hidden">
                                <button
                                    type="button"
                                    onClick={() => setMobileView("chat")}
                                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${mobileView === "chat"
                                        ? "bg-brand text-ink"
                                        : "text-ink-muted hover:text-ink"
                                        }`}
                                >
                                    Chat
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setMobileView("rail")}
                                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${mobileView === "rail"
                                        ? "bg-brand text-ink"
                                        : "text-ink-muted hover:text-ink"
                                        }`}
                                >
                                    Bag{bagCount > 0 ? ` (${bagCount})` : ""}
                                </button>
                            </div>
                        </>
                    )}
                </div>
            </header>

            {/* Body */}
            {bootingAuth ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-sm text-ink-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-brand" />
                    Restoring session…
                </div>
            ) : !user || !token ? (
                <AuthModal onAuthenticated={handleAuthenticated} />
            ) : (
                <div className="flex min-h-0 flex-1 overflow-hidden">
                    {/* Chat Stage */}
                    <main
                        className={`min-w-0 flex-1 flex-col ${mobileView === "chat" ? "flex" : "hidden lg:flex"
                            }`}
                    >
                        <ChatPanel
                            key={user.id}
                            token={token}
                            user={user}
                            onCartUpdate={setCart}
                            onOrderUpdate={handleOrderUpdate}
                        />
                    </main>

                    {/* Right Rail: Cart & Orders */}
                    <aside
                        className={`w-full shrink-0 flex-col border-l border-line bg-rail lg:w-[376px] ${mobileView === "rail" ? "flex" : "hidden lg:flex"
                            }`}
                    >
                        <div className="flex shrink-0 border-b border-line p-2">
                            <button
                                type="button"
                                onClick={() => setRightTab("cart")}
                                className={`flex flex-1 items-center justify-center gap-2 rounded-lg py-2 text-xs font-semibold transition ${rightTab === "cart"
                                    ? "bg-surface-elev text-ink shadow-inner"
                                    : "text-ink-muted hover:text-ink"
                                    }`}
                            >
                                <ShoppingBag
                                    className={`h-3.5 w-3.5 ${rightTab === "cart" ? "text-brand" : ""}`}
                                />
                                Cart
                                {bagCount > 0 && (
                                    <span className="rounded-full bg-brand px-1.5 py-0.5 text-[10px] font-bold leading-none text-ink">
                                        {bagCount}
                                    </span>
                                )}
                            </button>
                            <button
                                type="button"
                                onClick={() => setRightTab("orders")}
                                className={`flex flex-1 items-center justify-center gap-2 rounded-lg py-2 text-xs font-semibold transition ${rightTab === "orders"
                                    ? "bg-surface-elev text-ink shadow-inner"
                                    : "text-ink-muted hover:text-ink"
                                    }`}
                            >
                                <PackageCheck
                                    className={`h-3.5 w-3.5 ${rightTab === "orders" ? "text-brand" : ""}`}
                                />
                                Orders
                                {activeOrderCount > 0 && (
                                    <span className="rounded-full bg-safe/20 px-1.5 py-0.5 text-[10px] font-bold leading-none text-safe">
                                        {activeOrderCount}
                                    </span>
                                )}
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

                        {/* Locked Address Footer */}
                        <div className="shrink-0 border-t border-line px-4 py-3">
                            <div className="flex items-center gap-2 text-xs text-ink-muted">
                                <Lock className="h-3.5 w-3.5 shrink-0 text-brand" />
                                <MapPin className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                                <span className="truncate">{user.address}</span>
                            </div>
                        </div>
                    </aside>
                </div>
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