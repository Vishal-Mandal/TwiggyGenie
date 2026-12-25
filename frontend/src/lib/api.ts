import type {
    AuthSession,
    CartState,
    ChatHistoryResponse,
    ChatSSEEvent,
    OrderPreview,
    OrderSummary,
    UserProfile,
} from "../types";

const TOKEN_KEY = "twiggy_token";
const SESSION_KEY = "twiggy_session_id";

export class ApiError extends Error {
    status: number;
    code?: string;

    constructor(message: string, status: number, code?: string) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
    }
}

export function getStoredToken(): string | null {
    try {
        return window.localStorage.getItem(TOKEN_KEY);
    } catch {
        return null;
    }
}

export function setStoredToken(token: string | null): void {
    try {
        if (token) window.localStorage.setItem(TOKEN_KEY, token);
        else window.localStorage.removeItem(TOKEN_KEY);
    } catch {
        // Ignore storage quota / privacy mode errors
    }
}

export function getStoredSessionId(): string | null {
    try {
        return window.localStorage.getItem(SESSION_KEY);
    } catch {
        return null;
    }
}

export function setStoredSessionId(sessionId: string | null): void {
    try {
        if (sessionId) window.localStorage.setItem(SESSION_KEY, sessionId);
        else window.localStorage.removeItem(SESSION_KEY);
    } catch {
        // Ignore storage errors
    }
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
    let message = `Request failed (HTTP ${res.status})`;
    let code: string | undefined;

    try {
        const body = (await res.json()) as Record<string, unknown>;
        if (typeof body.error === "string") code = body.error;
        if (typeof body.message === "string") {
            message = body.message;
        } else if (typeof body.detail === "string") {
            message = body.detail;
        } else if (body.detail && typeof body.detail === "object" && !Array.isArray(body.detail)) {
            const detailObj = body.detail as Record<string, unknown>;
            if (typeof detailObj.error === "string") code = detailObj.error;
            if (typeof detailObj.message === "string") message = detailObj.message;
        } else if (Array.isArray(body.detail) && body.detail.length > 0) {
            const first = body.detail[0] as { msg?: string; loc?: unknown[] };
            const field = Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : "";
            message = first.msg
                ? `${field ? `${String(field)}: ` : ""}${first.msg}`
                : message;
        }
    } catch {
        // Fall back to HTTP status message
    }

    return new ApiError(message, res.status, code);
}

async function apiFetch<T>(
    path: string,
    options: RequestInit = {},
    token?: string | null,
): Promise<T> {
    const headers = new Headers(options.headers);
    if (options.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }
    if (token) {
        headers.set("Authorization", `Bearer ${token}`);
    }

    const res = await fetch(path, { ...options, headers });
    if (!res.ok) {
        throw await parseErrorResponse(res);
    }
    return (await res.json()) as T;
}

function normalizeAuthSession(raw: Record<string, unknown>): AuthSession {
    const token =
        typeof raw.token === "string"
            ? raw.token
            : typeof raw.access_token === "string"
                ? raw.access_token
                : "";
    const user = (raw.user ?? raw) as UserProfile;
    if (!token || !user?.id) {
        throw new ApiError("Unexpected auth response from server.", 500);
    }
    return { token, user };
}

export function checkHealth(): Promise<{ status?: string; model?: string }> {
    return apiFetch("/health");
}

export async function loginWithPassword(
    email: string,
    password: string,
): Promise<AuthSession> {
    const raw = await apiFetch<Record<string, unknown>>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
    });
    return normalizeAuthSession(raw);
}

export async function signupAccount(payload: {
    name: string;
    email: string;
    password: string;
    city: string;
    address: string;
    diet: string;
    allergens: string[];
    default_budget: number;
}): Promise<AuthSession> {
    const raw = await apiFetch<Record<string, unknown>>("/api/auth/signup", {
        method: "POST",
        body: JSON.stringify(payload),
    });
    return normalizeAuthSession(raw);
}

export async function createEvalSession(payload: {
    diet: string;
    allergens: string[];
    city: string;
    budget: number;
}): Promise<AuthSession> {
    const raw = await apiFetch<Record<string, unknown>>("/api/eval/token", {
        method: "POST",
        body: JSON.stringify(payload),
    });
    return normalizeAuthSession(raw);
}

export async function fetchProfile(token: string): Promise<UserProfile> {
    const raw = await apiFetch<Record<string, unknown>>("/api/profile", {}, token);
    return (raw.user ?? raw) as UserProfile;
}

export async function updateProfile(
    token: string,
    payload: Partial<Pick<UserProfile, "name" | "city" | "address" | "diet" | "allergens" | "default_budget">>,
): Promise<UserProfile> {
    const raw = await apiFetch<Record<string, unknown>>(
        "/api/profile",
        {
            method: "PATCH",
            body: JSON.stringify(payload),
        },
        token,
    );
    return (raw.user ?? raw) as UserProfile;
}

export function fetchCart(token: string): Promise<CartState> {
    return apiFetch<CartState>("/api/cart", {}, token);
}

export async function fetchOrders(token: string): Promise<OrderSummary[]> {
    const raw = await apiFetch<{ orders?: OrderSummary[] }>("/api/orders", {}, token);
    return Array.isArray(raw.orders) ? raw.orders : [];
}

export function fetchChatHistory(
    token: string,
    sessionId?: string | null,
    limit = 40,
): Promise<ChatHistoryResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (sessionId) params.set("session_id", sessionId);
    return apiFetch<ChatHistoryResponse>(`/api/chat/history?${params.toString()}`, {}, token);
}

export function clearChatHistory(
    token: string,
    sessionId?: string | null,
): Promise<{ deleted: number; session_id: string | null }> {
    const params = new URLSearchParams();
    if (sessionId) params.set("session_id", sessionId);
    const qs = params.toString();
    return apiFetch(
        `/api/chat/history${qs ? `?${qs}` : ""}`,
        { method: "DELETE" },
        token,
    );
}

function dispatchSSEBlock(
    block: string,
    onEvent: (evt: ChatSSEEvent) => void,
): void {
    let eventName = "message";
    const dataLines: string[] = [];

    for (const rawLine of block.split("\n")) {
        const line = rawLine.trimEnd();
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
        }
    }

    if (dataLines.length === 0) return;

    try {
        const data = JSON.parse(dataLines.join("\n")) as unknown;
        onEvent({ event: eventName, data } as ChatSSEEvent);
    } catch {
        // Ignore malformed frame rather than crashing the active stream
    }
}

export async function streamGenieChat(params: {
    token: string;
    message: string;
    sessionId?: string | null;
    signal?: AbortSignal;
    onEvent: (evt: ChatSSEEvent) => void;
}): Promise<void> {
    const { token, message, sessionId, signal, onEvent } = params;

    const res = await fetch("/api/chat/stream", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
        },
        body: JSON.stringify({
            message,
            session_id: sessionId || null,
        }),
        signal,
    });

    if (!res.ok) {
        throw await parseErrorResponse(res);
    }
    if (!res.body) {
        throw new ApiError("Server did not return a readable stream.", 500);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
            const parts = buffer.split("\n\n");
            buffer = parts.pop() ?? "";

            for (const part of parts) {
                if (part.trim()) dispatchSSEBlock(part, onEvent);
            }
        }

        buffer += decoder.decode().replace(/\r\n/g, "\n");
        if (buffer.trim()) {
            dispatchSSEBlock(buffer, onEvent);
        }
    } finally {
        reader.releaseLock();
    }
}

export function addCartItem(
    token: string,
    dishId: string,
    quantity = 1,
    options?: { setQuantity?: boolean; replaceCart?: boolean },
): Promise<unknown> {
    return apiFetch(
        "/api/cart/items",
        {
            method: "POST",
            body: JSON.stringify({
                dish_id: dishId,
                quantity,
                set_quantity: options?.setQuantity ?? false,
                replace_cart: options?.replaceCart ?? false,
            }),
        },
        token,
    );
}

export function setCartItemQuantity(
    token: string,
    dishId: string,
    quantity: number,
): Promise<unknown> {
    return addCartItem(token, dishId, quantity, { setQuantity: true });
}

export function removeCartItem(
    token: string,
    dishId: string,
): Promise<unknown> {
    return apiFetch(
        `/api/cart/items/${encodeURIComponent(dishId)}`,
        { method: "DELETE" },
        token,
    );
}

export function clearCart(token: string): Promise<unknown> {
    return apiFetch("/api/cart", { method: "DELETE" }, token);
}

export function previewOrder(token: string): Promise<OrderPreview> {
    return apiFetch<OrderPreview>(
        "/api/orders/preview",
        { method: "POST" },
        token,
    );
}

export function placeOrder(
    token: string,
    confirmationId: string,
    confirmHighValue = false,
): Promise<OrderSummary> {
    return apiFetch<OrderSummary>(
        "/api/orders",
        {
            method: "POST",
            body: JSON.stringify({
                confirmation_id: confirmationId,
                confirm_high_value: confirmHighValue,
            }),
        },
        token,
    );
}

export function cancelOrder(
    token: string,
    orderId: string,
): Promise<OrderSummary> {
    return apiFetch<OrderSummary>(
        `/api/orders/${encodeURIComponent(orderId)}/cancel`,
        { method: "POST" },
        token,
    );
}

export async function streamOrders(params: {
    token: string;
    signal?: AbortSignal;
    onOpen?: () => void;
    onEvent: (eventName: string, data: unknown) => void;
}): Promise<void> {
    const { token, signal, onOpen, onEvent } = params;

    const res = await fetch("/api/orders/stream", {
        method: "GET",
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "text/event-stream",
        },
        signal,
    });

    if (!res.ok) {
        throw await parseErrorResponse(res);
    }
    if (!res.body) {
        throw new ApiError("Order stream did not return a readable body.", 500);
    }

    onOpen?.();

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const emitBlock = (block: string) => {
        let eventName = "message";
        const dataLines: string[] = [];

        for (const rawLine of block.split("\n")) {
            const line = rawLine.trimEnd();
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
            }
        }

        if (dataLines.length === 0) return;

        try {
            onEvent(eventName, JSON.parse(dataLines.join("\n")) as unknown);
        } catch {
            // Skip non-JSON keepalive or malformed frames
        }
    };

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
            const parts = buffer.split("\n\n");
            buffer = parts.pop() ?? "";

            for (const part of parts) {
                if (part.trim()) emitBlock(part);
            }
        }

        buffer += decoder.decode().replace(/\r\n/g, "\n");
        if (buffer.trim()) {
            emitBlock(buffer);
        }
    } finally {
        reader.releaseLock();
    }
}