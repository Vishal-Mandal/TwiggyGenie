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
    Clock,
    Send,
    Sparkles,
    Square,
    Trash2,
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
}

export default function ChatPanel({
    token,
    user,
    onCartUpdate,
    onOrderUpdate,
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

    const abortRef = useRef<AbortController | null>(null);
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    const mealWindow = getISTWindowLabel();

    const starterPrompts = [
        `Find me a spicy ${user.diet === "nonveg" ? "" : `${user.diet} `}meal under ₹${Math.min(user.default_budget, 400)} in ${user.city}`,
        "Order my usual and show the preview",
        "Kuch spicy options dikhao 400 ke andar",
        "Find me Biryani restaurants in Pune",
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
        if (distanceFromBottom < 180 || isStreaming) {
            el.scrollTop = el.scrollHeight;
        }
    }, [messages, isStreaming]);

    // Auto-size textarea
    useEffect(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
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
                            // Merge compact tool_end result payloads into final saved trace list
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
            setConfirmClear(false);
        } catch (err) {
            setBannerError(
                err instanceof ApiError ? err.message : "Could not clear chat history.",
            );
            setConfirmClear(false);
        }
    }

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            {/* Compact Session Strip */}
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-line/70 px-4 lg:px-6">
                <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <Clock className="h-3.5 w-3.5 text-brand" />
                    <span>
                        <strong className="font-semibold text-ink">{mealWindow}</strong> window ·{" "}
                        {user.city}
                    </span>
                    {user.allergens.length > 0 && (
                        <span className="hidden rounded-full border border-warn/40 bg-warn/10 px-2 py-0.5 text-[10px] font-semibold capitalize text-warn sm:inline">
                            No {user.allergens.join(", ")}
                        </span>
                    )}
                </div>

                {messages.length > 0 && !isStreaming && (
                    <button
                        type="button"
                        onClick={() => void handleClear()}
                        onBlur={() => setConfirmClear(false)}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${confirmClear
                            ? "bg-brand text-ink"
                            : "text-ink-dim hover:bg-surface-elev hover:text-ink"
                            }`}
                    >
                        <Trash2 className="h-3 w-3" />
                        {confirmClear ? "Confirm clear?" : "Clear chat"}
                    </button>
                )}
            </div>

            {/* Scrollable Thread */}
            <div
                ref={scrollContainerRef}
                className="flex-1 overflow-y-auto px-4 py-6 lg:px-8"
            >
                <div className="mx-auto flex max-w-2xl flex-col gap-5">
                    {loadingHistory ? (
                        <div className="py-12 text-center text-xs text-ink-dim">
                            Loading conversation…
                        </div>
                    ) : messages.length === 0 ? (
                        <div className="space-y-6 pt-6">
                            <div className="space-y-2">
                                <div className="inline-flex items-center gap-1.5 rounded-full border border-brand/30 bg-brand-muted px-3 py-1 text-xs font-medium text-ink">
                                    <Sparkles className="h-3.5 w-3.5 text-brand" />
                                    {mealWindow} recommendations ready
                                </div>
                                <h1 className="font-display text-3xl font-bold tracking-tight text-ink sm:text-4xl">
                                    What are you craving, {user.name.split(" ")[0]}?
                                </h1>
                                <p className="text-sm leading-relaxed text-ink-muted">
                                    Ask in English or Hinglish. Genie searches live menus over MCP, hides
                                    unsafe dishes automatically, and asks before placing any order.
                                </p>
                            </div>

                            <div className="grid gap-2.5 sm:grid-cols-2">
                                {starterPrompts.map((prompt) => (
                                    <button
                                        key={prompt}
                                        type="button"
                                        onClick={() => void sendMessage(prompt)}
                                        className="rounded-xl border border-line bg-surface p-3.5 text-left text-xs leading-snug text-ink-muted transition hover:border-brand/60 hover:bg-surface-elev hover:text-ink"
                                    >
                                        &ldquo;{prompt}&rdquo;
                                    </button>
                                ))}
                            </div>
                        </div>
                    ) : (
                        messages.map((msg) =>
                            msg.role === "user" ? (
                                <div key={msg.id} className="flex justify-end">
                                    <div className="max-w-[82%] rounded-2xl rounded-br-sm bg-brand px-4 py-2.5 text-sm leading-relaxed text-ink shadow-md shadow-brand/15">
                                        {msg.content}
                                    </div>
                                </div>
                            ) : (
                                <div key={msg.id} className="flex items-start gap-3">
                                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-brand/40 bg-brand-muted text-brand">
                                        <Sparkles className="h-3.5 w-3.5" />
                                    </div>

                                    <div className="min-w-0 flex-1 space-y-2.5">
                                        {/* G1 Collapsible Tool Calls */}
                                        {msg.tool_calls.length > 0 && (
                                            <div className="space-y-1.5">
                                                {msg.tool_calls.map((tc) => (
                                                    <ToolCallCard key={tc.id} trace={tc} />
                                                ))}
                                            </div>
                                        )}

                                        {/* Assistant Text */}
                                        {msg.content ? (
                                            <div className="rounded-2xl rounded-tl-sm border border-line bg-surface px-4 py-3">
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
                                            <div className="inline-flex items-center gap-2 rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-xs text-ink-muted">
                                                <span className="flex gap-1">
                                                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:0ms]" />
                                                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:150ms]" />
                                                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-brand [animation-delay:300ms]" />
                                                </span>
                                                <span>
                                                    {msg.tool_calls.length > 0
                                                        ? "Drafting reply…"
                                                        : "Genie is thinking…"}
                                                    {elapsedSec > 0 ? ` ${elapsedSec}s` : ""}
                                                </span>
                                            </div>
                                        ) : null}

                                        {/* Inline Stream Error */}
                                        {msg.error && (
                                            <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-warn">
                                                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                                <span>{msg.error}</span>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            ),
                        )
                    )}
                </div>
            </div>

            {/* Composer */}
            <div className="shrink-0 border-t border-line bg-canvas px-4 py-3 lg:px-8">
                {bannerError && (
                    <div className="mx-auto mb-2 flex max-w-2xl items-center gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-warn">
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        <span>{bannerError}</span>
                    </div>
                )}

                <form
                    onSubmit={handleSubmit}
                    className="mx-auto flex max-w-2xl items-end gap-2 rounded-2xl border border-line bg-surface px-3.5 py-2 focus-within:border-brand/60"
                >
                    <textarea
                        ref={textareaRef}
                        rows={1}
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        onKeyDown={handleKeyDown}
                        placeholder="Ask Genie for food, edits, tracking, or Hinglish recommendations…"
                        disabled={isStreaming}
                        className="max-h-32 min-h-[24px] min-w-0 flex-1 resize-none bg-transparent py-1 text-sm text-ink placeholder:text-ink-dim focus:outline-none disabled:opacity-60"
                    />

                    {isStreaming ? (
                        <button
                            type="button"
                            onClick={stopStreaming}
                            aria-label="Stop response"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-brand/50 bg-brand-muted text-brand transition hover:bg-brand hover:text-ink"
                        >
                            <Square className="h-3.5 w-3.5 fill-current" />
                        </button>
                    ) : (
                        <button
                            type="submit"
                            disabled={!input.trim()}
                            aria-label="Send message"
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand text-ink transition hover:bg-brand-hover disabled:opacity-40"
                        >
                            <Send className="h-4 w-4" />
                        </button>
                    )}
                </form>
                <p className="pb-6 mx-auto mt-1.5 max-w-2xl text-center text-[10px] text-ink-dim">
                    Enter to send · Shift+Enter for new line · Always previewed before checkout
                </p>
            </div>
        </div>
    );
}