import {
    type FormEvent,
    type KeyboardEvent,
    useEffect,
    useRef,
    useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
    AlertCircle,
    ChevronDown,
    ChevronRight,
    Clock,
    Flame,
    History,
    Loader2,
    Send,
    ShieldAlert,
    Sparkles,
    Square,
    Star,
    Trash2,
    Zap,
} from "lucide-react";
import {
    ApiError,
    clearChatHistory,
    fetchChatHistory,
    getStoredSessionId,
    setStoredSessionId,
    streamGenieChat,
} from "../lib/api";
import type {
    CartState,
    ChatMessageItem,
    OrderSummary,
    ToolCallTrace,
    UserProfile,
} from "../types";
import {
    DishCarousel,
    extractCardsFromToolCalls,
    OrderPreviewCard,
} from "./DishCarousel";
import GenieOrb from "./GenieOrb";
import ToolCallCard from "./ToolCallCard";

function getISTWindowLabel(): string {
    const istMs = Date.now() + 5.5 * 60 * 60 * 1000;
    const hour = new Date(istMs).getUTCHours();
    if (hour >= 5 && hour < 11) return "Breakfast";
    if (hour >= 11 && hour < 16) return "Lunch";
    if (hour >= 16 && hour < 19) return "Evening Snacks";
    if (hour >= 19 && hour < 23) return "Dinner";
    return "Late Night";
}

interface ChatPanelProps {
    token: string;
    user: UserProfile;
    onCartUpdate: (cart: CartState) => void;
    onOrderUpdate: (orderId: string, status: string, order?: OrderSummary) => void;
    onOpenCart?: () => void;
}

interface QuickChip {
    label: string;
    prompt: string;
    icon: "history" | "flame" | "zap" | "clock" | "sparkles" | "star";
    accent: string;
}

function ChipIcon({ icon, className }: { icon: QuickChip["icon"]; className: string }) {
    if (icon === "history") return <History className={className} />;
    if (icon === "flame") return <Flame className={className} />;
    if (icon === "zap") return <Zap className={className} />;
    if (icon === "clock") return <Clock className={className} />;
    if (icon === "star") return <Star className={className} />;
    return <Sparkles className={className} />;
}

export default function ChatPanel({
    token,
    user,
    onCartUpdate,
    onOrderUpdate,
    onOpenCart,
}: ChatPanelProps) {
    const [messages, setMessages] = useState<ChatMessageItem[]>([]);
    const [sessionId, setSessionId] = useState<string | null>(() =>
        getStoredSessionId(),
    );
    const [loadingHistory, setLoadingHistory] = useState(true);
    const [input, setInput] = useState("");
    const [isStreaming, setIsStreaming] = useState(false);
    const [elapsedSec, setElapsedSec] = useState(0);
    const [confirmClear, setConfirmClear] = useState(false);
    const [bannerError, setBannerError] = useState<string | null>(null);
    const [openTraces, setOpenTraces] = useState<Record<string, boolean>>({});
    const [expandedCarousels, setExpandedCarousels] = useState<Record<string, boolean>>({});

    const abortRef = useRef<AbortController | null>(null);
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    const mealWindow = getISTWindowLabel();
    const budgetCap = Math.min(user.default_budget || 350, 350);
    const firstName = user.name.trim().split(/\s+/)[0] || "there";
    const userInitial = (user.name.trim()[0] || "U").toUpperCase();

    const row1Chips: QuickChip[] = [
        {
            label: "Order My Usual",
            prompt: "Order my usual and show the preview",
            icon: "history",
            accent: "text-brand",
        },
        {
            label: `Spicy ${mealWindow}`,
            prompt: `Find me a spicy ${user.diet === "nonveg" ? "" : `${user.diet} `}${mealWindow.toLowerCase()} option under ₹${Math.min(user.default_budget, 400)} in ${user.city}`,
            icon: "flame",
            accent: "text-brand",
        },
        {
            label: `Under ₹${budgetCap}`,
            prompt: `Show me safe meals under ₹${budgetCap} in ${user.city}`,
            icon: "zap",
            accent: "text-safe",
        },
    ];

    const row2Chips: QuickChip[] = [
        {
            label: "Fastest ETA",
            prompt: `Find the fastest delivery options right now in ${user.city}`,
            icon: "clock",
            accent: "text-ink",
        },
        {
            label: "Kuch spicy dikhao",
            prompt: `Kuch spicy options dikhao ${Math.min(user.default_budget, 400)} ke andar`,
            icon: "sparkles",
            accent: "text-brand",
        },
        {
            label: "Top Rated Near Me",
            prompt: `Show me top-rated open restaurants in ${user.city}`,
            icon: "star",
            accent: "text-amber-600",
        },
    ];

    // Restore last conversation for this user
    useEffect(() => {
        let active = true;
        setLoadingHistory(true);
        setBannerError(null);

        fetchChatHistory(token, getStoredSessionId(), 40)
            .then((res) => {
                if (!active) return;
                setSessionId(res.session_id);
                if (res.session_id) setStoredSessionId(res.session_id);
                const restored: ChatMessageItem[] = res.messages.map((m) => ({
                    id: String(m.id),
                    role: m.role,
                    content: m.content,
                    tool_calls: (m.tool_calls ?? []).map((tc) => ({
                        ...tc,
                        status: tc.is_error ? "error" : "done",
                    })),
                    created_at: m.created_at,
                }));
                setMessages(restored);
            })
            .catch(() => {
                if (!active) return;
                setMessages([]);
            })
            .finally(() => {
                if (active) setLoadingHistory(false);
            });

        return () => {
            active = false;
            abortRef.current?.abort();
        };
    }, [token]);

    // Live elapsed counter while Genie runs multi-step MCP calls
    useEffect(() => {
        if (!isStreaming) {
            setElapsedSec(0);
            return;
        }
        const timer = window.setInterval(() => {
            setElapsedSec((prev) => prev + 1);
        }, 1000);
        return () => window.clearInterval(timer);
    }, [isStreaming]);

    // Auto-scroll when new content streams in (only if near bottom)
    useEffect(() => {
        const el = scrollContainerRef.current;
        if (!el) return;
        const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distanceFromBottom < 220 || isStreaming) {
            el.scrollTop = el.scrollHeight;
        }
    }, [messages, isStreaming]);

    // Auto-size textarea cleanly
    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
    }, [input]);

    function stopStreaming() {
        abortRef.current?.abort();
    }

    async function sendMessage(rawText: string) {
        const text = rawText.trim();
        if (!text || isStreaming) return;

        setBannerError(null);
        setConfirmClear(false);
        setInput("");

        const userMsg: ChatMessageItem = {
            id: `user_${Date.now()}`,
            role: "user",
            content: text,
            tool_calls: [],
        };
        const assistantId = `asst_${Date.now()}`;
        const placeholderMsg: ChatMessageItem = {
            id: assistantId,
            role: "assistant",
            content: "",
            tool_calls: [],
            streaming: true,
        };

        setMessages((prev) => [...prev, userMsg, placeholderMsg]);
        setIsStreaming(true);

        const controller = new AbortController();
        abortRef.current = controller;

        const patchAssistant = (
            updater: (msg: ChatMessageItem) => ChatMessageItem,
        ) => {
            setMessages((prev) =>
                prev.map((m) => (m.id === assistantId ? updater(m) : m)),
            );
        };

        try {
            await streamGenieChat({
                token,
                message: text,
                sessionId,
                signal: controller.signal,
                onEvent: (evt) => {
                    if (evt.event === "meta") {
                        setSessionId(evt.data.session_id);
                        setStoredSessionId(evt.data.session_id);
                    } else if (evt.event === "token") {
                        patchAssistant((m) => ({
                            ...m,
                            content: m.content + evt.data.text,
                        }));
                    } else if (evt.event === "tool_start") {
                        const started: ToolCallTrace = {
                            id: evt.data.id,
                            name: evt.data.name,
                            args: evt.data.args ?? {},
                            status: "running",
                            is_error: false,
                        };
                        patchAssistant((m) => ({
                            ...m,
                            tool_calls: [...m.tool_calls, started],
                        }));
                    } else if (evt.event === "tool_end") {
                        patchAssistant((m) => {
                            const idx = m.tool_calls.findIndex((t) => t.id === evt.data.id);
                            const finished: ToolCallTrace = {
                                id: evt.data.id,
                                name: evt.data.name,
                                args: evt.data.args ?? {},
                                status: evt.data.is_error ? "error" : "done",
                                is_error: evt.data.is_error,
                                error_code: evt.data.error_code ?? null,
                                summary: evt.data.summary,
                                result: evt.data.result,
                            };
                            if (idx === -1) {
                                return { ...m, tool_calls: [...m.tool_calls, finished] };
                            }
                            const next = [...m.tool_calls];
                            next[idx] = finished;
                            return { ...m, tool_calls: next };
                        });
                    } else if (evt.event === "cart_update") {
                        onCartUpdate(evt.data.cart);
                    } else if (evt.event === "order_update") {
                        onOrderUpdate(
                            evt.data.order_id,
                            evt.data.status,
                            evt.data.order,
                        );
                    } else if (evt.event === "error") {
                        patchAssistant((m) => ({
                            ...m,
                            streaming: false,
                            error: evt.data.message,
                        }));
                    } else if (evt.event === "done") {
                        setSessionId(evt.data.session_id);
                        setStoredSessionId(evt.data.session_id);
                        patchAssistant((m) => {
                            const existingResults = new Map(
                                m.tool_calls.map((t) => [t.id, t.result]),
                            );
                            const mergedTraces: ToolCallTrace[] = (
                                evt.data.tool_calls ?? m.tool_calls
                            ).map((tc) => ({
                                ...tc,
                                status: tc.is_error ? "error" : "done",
                                result: tc.result ?? existingResults.get(tc.id),
                            }));
                            return {
                                ...m,
                                id: String(evt.data.message_id || m.id),
                                content: evt.data.text || m.content,
                                tool_calls: mergedTraces,
                                streaming: false,
                            };
                        });
                    }
                },
            });
        } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
                patchAssistant((m) => ({
                    ...m,
                    streaming: false,
                    content: m.content || "_Generation stopped._",
                    tool_calls: m.tool_calls.map((tc) =>
                        tc.status === "running" ? { ...tc, status: "done" } : tc,
                    ),
                }));
            } else {
                const msg =
                    err instanceof ApiError
                        ? err.message
                        : "Connection lost while streaming from Genie.";
                patchAssistant((m) => ({ ...m, streaming: false, error: msg }));
            }
        } finally {
            abortRef.current = null;
            setIsStreaming(false);
        }
    }

    function handleSubmit(e: FormEvent) {
        e.preventDefault();
        void sendMessage(input);
    }

    function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void sendMessage(input);
        }
    }

    async function handleClear() {
        if (!confirmClear) {
            setConfirmClear(true);
            return;
        }
        setBannerError(null);
        try {
            await clearChatHistory(token, sessionId);
            setMessages([]);
            setSessionId(null);
            setStoredSessionId(null);
            setOpenTraces({});
            setExpandedCarousels({});
            setConfirmClear(false);
        } catch (err) {
            setBannerError(
                err instanceof ApiError ? err.message : "Could not clear chat history.",
            );
            setConfirmClear(false);
        }
    }

    const hasMessages = messages.length > 0;

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            {/* Scrollable Stage */}
            <div
                ref={scrollContainerRef}
                className="flex-1 overflow-y-auto px-4 pb-6 pt-3 sm:px-6 lg:px-8"
            >
                <div className="mx-auto flex w-full max-w-[740px] flex-col">
                    {loadingHistory ? (
                        <div className="flex min-h-[55dvh] items-center justify-center gap-2 text-xs text-ink-dim">
                            <Loader2 className="h-4 w-4 animate-spin text-brand" />
                            Loading conversation…
                        </div>
                    ) : !hasMessages ? (
                        /* ---------------- PANEL 1: Hero Landing ---------------- */
                        <div className="flex min-h-[calc(100dvh-195px)] flex-col items-center justify-center py-6 text-center">
                            <GenieOrb size="hero" />

                            <div className="mt-7 flex items-center gap-2">
                                <span className="text-[11.5px] font-medium tracking-wide text-ink-dim">
                                    AI-powered ordering
                                </span>
                                <span className="h-1 w-1 rounded-full bg-black/15" />
                                <span className="text-[11.5px] font-medium text-ink-muted">
                                    {mealWindow} · {user.city}
                                </span>
                            </div>

                            <h1 className="mt-2.5 font-display text-[30px] font-bold leading-[1.12] tracking-[-0.03em] text-ink sm:text-[40px]">
                                Hey {firstName}, tell me your craving.
                                <br />
                                I&apos;ll handle the rest.
                            </h1>

                            {user.allergens.length > 0 && (
                                <div className="mt-4 inline-flex items-center gap-1.5 rounded-full border border-line bg-white/80 px-3 py-1 text-[11px] font-medium text-ink-muted shadow-sm">
                                    <ShieldAlert className="h-3.5 w-3.5 text-brand" />
                                    <span className="capitalize">
                                        Safely avoiding {user.allergens.join(", ")}
                                    </span>
                                </div>
                            )}

                            {/* Staggered 2-Row Quick Suggestions */}
                            <div className="mt-10 w-full max-w-[660px] text-center">
                                <p className="mb-3 text-[11px] font-medium tracking-wide text-ink-dim">
                                    Quick Suggestions
                                </p>
                                <div className="space-y-2.5">
                                    <div className="no-scrollbar flex items-center justify-start gap-2.5 overflow-x-auto px-1 pb-1 sm:justify-center">
                                        {row1Chips.map((chip) => (
                                            <button
                                                key={chip.label}
                                                type="button"
                                                onClick={() => void sendMessage(chip.prompt)}
                                                className="genie-pill-shadow inline-flex shrink-0 items-center gap-2 rounded-full border border-black/[0.04] bg-white px-4 py-2.5 text-[12.5px] font-medium text-ink transition hover:-translate-y-0.5 hover:border-brand/25"
                                            >
                                                <ChipIcon
                                                    icon={chip.icon}
                                                    className={`h-3.5 w-3.5 ${chip.accent}`}
                                                />
                                                {chip.label}
                                            </button>
                                        ))}
                                    </div>
                                    <div className="no-scrollbar flex items-center justify-start gap-2.5 overflow-x-auto px-1 pb-1 sm:justify-center">
                                        {row2Chips.map((chip) => (
                                            <button
                                                key={chip.label}
                                                type="button"
                                                onClick={() => void sendMessage(chip.prompt)}
                                                className="genie-pill-shadow inline-flex shrink-0 items-center gap-2 rounded-full border border-black/[0.04] bg-white px-4 py-2.5 text-[12.5px] font-medium text-ink transition hover:-translate-y-0.5 hover:border-brand/25"
                                            >
                                                <ChipIcon
                                                    icon={chip.icon}
                                                    className={`h-3.5 w-3.5 ${chip.accent}`}
                                                />
                                                {chip.label}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        </div>
                    ) : (
                        /* ---------------- PANEL 2: Conversation Stream ---------------- */
                        <div className="flex flex-col gap-5 pt-2">
                            {/* Subtle Context & New Chat Strip */}
                            <div className="flex items-center justify-between gap-2 pb-1">
                                <div className="flex items-center gap-2 text-[11px] font-medium text-ink-dim">
                                    <span>{mealWindow} · {user.city}</span>
                                    {user.allergens.length > 0 && (
                                        <span className="hidden rounded-full bg-white px-2 py-0.5 text-[10px] font-semibold capitalize text-warn shadow-sm sm:inline">
                                            No {user.allergens.join(", ")}
                                        </span>
                                    )}
                                </div>

                                {!isStreaming && (
                                    <button
                                        type="button"
                                        onClick={() => void handleClear()}
                                        onBlur={() => setConfirmClear(false)}
                                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${confirmClear
                                                ? "bg-brand text-white"
                                                : "text-ink-dim hover:bg-white hover:text-ink"
                                            }`}
                                    >
                                        <Trash2 className="h-3 w-3" />
                                        {confirmClear ? "Confirm clear?" : "New chat"}
                                    </button>
                                )}
                            </div>

                            {messages.map((msg) => {
                                if (msg.role === "user") {
                                    return (
                                        <div key={msg.id} className="flex items-center justify-end gap-2.5">
                                            <div className="genie-pill-shadow max-w-[78%] rounded-full border border-black/[0.04] bg-white px-4 py-2.5 text-[13.5px] leading-snug text-ink">
                                                {msg.content}
                                            </div>
                                            <div
                                                aria-hidden="true"
                                                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink text-[11px] font-bold text-white"
                                            >
                                                {userInitial}
                                            </div>
                                        </div>
                                    );
                                }

                                const cards = extractCardsFromToolCalls(msg.tool_calls);
                                const cardCount = cards.dishes.length || cards.restaurants.length;
                                const hasCards = cardCount > 0;
                                const isCarouselExpanded = Boolean(expandedCarousels[msg.id]);

                                const runningTool = msg.tool_calls.find((t) => t.status === "running");
                                const errorCount = msg.tool_calls.filter(
                                    (t) => t.status !== "running" && t.is_error,
                                ).length;
                                const isTraceOpen =
                                    openTraces[msg.id] !== undefined
                                        ? openTraces[msg.id]
                                        : errorCount > 0;

                                return (
                                    <div key={msg.id} className="flex items-start gap-2.5 sm:gap-3">
                                        <GenieOrb
                                            size="avatar"
                                            thinking={Boolean(msg.streaming)}
                                            className="mt-1"
                                        />

                                        <div className="min-w-0 flex-1 space-y-2.5">
                                            {/* Live MCP Call Status Pill while streaming */}
                                            {runningTool && (
                                                <div className="inline-flex items-center gap-2 rounded-full border border-brand/20 bg-white px-3 py-1 text-[11px] font-medium text-ink-muted shadow-sm">
                                                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-brand" />
                                                    <span>
                                                        Running{" "}
                                                        <span className="font-mono text-ink">
                                                            {runningTool.name}
                                                        </span>
                                                        {elapsedSec > 0 ? ` · ${elapsedSec}s` : "…"}
                                                    </span>
                                                </div>
                                            )}

                                            {/* Assistant Prose Bubble */}
                                            {msg.content ? (
                                                <div className="genie-card-shadow max-w-[96%] rounded-[22px] rounded-tl-md border border-black/[0.03] bg-white px-4 py-3">
                                                    <div className="genie-md">
                                                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                                                            {msg.content}
                                                        </ReactMarkdown>
                                                    </div>
                                                    {msg.streaming && (
                                                        <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-brand align-middle" />
                                                    )}
                                                </div>
                                            ) : msg.streaming ? (
                                                <div className="genie-pill-shadow inline-flex items-center gap-2 rounded-full border border-black/[0.04] bg-white px-4 py-2.5 text-xs text-ink-muted">
                                                    <span className="flex gap-1">
                                                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:0ms]" />
                                                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:150ms]" />
                                                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:300ms]" />
                                                    </span>
                                                    <span>
                                                        {msg.tool_calls.length > 0
                                                            ? "Preparing results…"
                                                            : "Genie is thinking…"}
                                                        {elapsedSec > 0 ? ` ${elapsedSec}s` : ""}
                                                    </span>
                                                </div>
                                            ) : null}

                                            {/* Panel 2 Horizontal Dish / Restaurant Carousel */}
                                            {hasCards && (
                                                <DishCarousel
                                                    dishes={cards.dishes}
                                                    restaurants={cards.restaurants}
                                                    expanded={isCarouselExpanded}
                                                    token={token}
                                                    onCartUpdate={onCartUpdate}
                                                    onOpenCart={onOpenCart}
                                                    onPromptSend={(p) => void sendMessage(p)}
                                                />
                                            )}

                                            {/* Order Preview Highlight Card */}
                                            {cards.preview && (
                                                <OrderPreviewCard
                                                    preview={cards.preview}
                                                    onOpenCart={onOpenCart}
                                                />
                                            )}

                                            {/* Action Row: View All Options (left) + G1 Tool Trace "Sources" slot (right) */}
                                            {(hasCards || msg.tool_calls.length > 0) && (
                                                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                                                    <div>
                                                        {cardCount > 2 && (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    setExpandedCarousels((prev) => ({
                                                                        ...prev,
                                                                        [msg.id]: !prev[msg.id],
                                                                    }))
                                                                }
                                                                className="rounded-full bg-ink px-4 py-2 text-[11.5px] font-semibold text-white transition hover:bg-black/85"
                                                            >
                                                                {isCarouselExpanded
                                                                    ? "Show Carousel"
                                                                    : `View All Options (${cardCount})`}
                                                            </button>
                                                        )}
                                                    </div>

                                                    {msg.tool_calls.length > 0 && (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                setOpenTraces((prev) => ({
                                                                    ...prev,
                                                                    [msg.id]: !isTraceOpen,
                                                                }))
                                                            }
                                                            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11px] font-medium transition ${errorCount > 0
                                                                    ? "border-warn/35 bg-amber-50 text-warn hover:bg-amber-100/70"
                                                                    : "border-line bg-white/85 text-ink-muted hover:border-line-strong hover:text-ink"
                                                                }`}
                                                        >
                                                            <span
                                                                className={`h-2 w-2 rounded-full ${runningTool
                                                                        ? "animate-pulse bg-brand"
                                                                        : errorCount > 0
                                                                            ? "bg-warn"
                                                                            : "bg-safe"
                                                                    }`}
                                                            />
                                                            <span>
                                                                {msg.tool_calls.length}{" "}
                                                                {msg.tool_calls.length === 1
                                                                    ? "tool"
                                                                    : "tools"}
                                                                {errorCount > 0
                                                                    ? ` · ${errorCount} blocked`
                                                                    : " · Trace"}
                                                            </span>
                                                            {isTraceOpen ? (
                                                                <ChevronDown className="h-3 w-3" />
                                                            ) : (
                                                                <ChevronRight className="h-3 w-3" />
                                                            )}
                                                        </button>
                                                    )}
                                                </div>
                                            )}

                                            {/* Expanded G1 Tool Call Accordion */}
                                            {isTraceOpen && msg.tool_calls.length > 0 && (
                                                <div className="space-y-1.5 pt-1">
                                                    {msg.tool_calls.map((tc) => (
                                                        <ToolCallCard key={tc.id} trace={tc} />
                                                    ))}
                                                </div>
                                            )}

                                            {/* Inline Stream Error */}
                                            {msg.error && (
                                                <div className="flex items-start gap-2 rounded-2xl border border-warn/30 bg-amber-50 px-3.5 py-2.5 text-xs text-warn">
                                                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                                    <span>{msg.error}</span>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>

            {/* Floating Pill Composer (no '+' icon, no voice waveform icon) */}
            <div className="shrink-0 px-4 pb-6 pt-2 sm:px-6 lg:px-8">
                {bannerError && (
                    <div className="mx-auto mb-2 flex max-w-[740px] items-center gap-2 rounded-full border border-warn/30 bg-amber-50 px-4 py-1.5 text-xs text-warn">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span>{bannerError}</span>
                    </div>
                )}

                <form
                    onSubmit={handleSubmit}
                    className="genie-composer-shadow mx-auto flex max-w-[740px] items-end gap-2 rounded-[28px] border border-black/[0.06] bg-white py-2 pl-5 pr-2 transition focus-within:border-brand/40"
                >
                    <textarea
                        ref={textareaRef}
                        rows={1}
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyDown={handleKeyDown}
                        placeholder={
                            hasMessages
                                ? "I want something different, like..."
                                : "What do you want?"
                        }
                        disabled={isStreaming}
                        className="max-h-28 min-h-[26px] min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[14px] text-ink placeholder:text-ink-dim focus:outline-none disabled:opacity-60"
                    />

                    {isStreaming ? (
                        <button
                            type="button"
                            onClick={stopStreaming}
                            aria-label="Stop response"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand text-white transition hover:bg-brand-hover"
                        >
                            <Square className="h-3.5 w-3.5 fill-current" />
                        </button>
                    ) : (
                        <button
                            type="submit"
                            disabled={!input.trim()}
                            aria-label="Send message"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-ink text-white transition hover:bg-black/85 disabled:bg-black/10 disabled:text-ink-dim"
                        >
                            <Send className="h-4 w-4" />
                        </button>
                    )}
                </form>

                <p className="mx-auto mt-2 max-w-[740px] text-center text-[10.5px] text-ink-dim">
                    Enter to send · Shift+Enter for new line · Always previewed before checkout
                </p>
            </div>
        </div>
    );
}