export interface UserProfile {
    id: string;
    email: string;
    name: string;
    city: string;
    address: string;
    lat?: number;
    lng?: number;
    diet: string;
    allergens: string[];
    default_budget: number;
    is_eval_user?: boolean;
}

export interface AuthSession {
    token: string;
    user: UserProfile;
}

export interface ToolCallTrace {
    id: string;
    name: string;
    args: Record<string, unknown>;
    status?: "running" | "done" | "error";
    is_error: boolean;
    error_code?: string | null;
    summary?: string;
    result?: unknown;
}

export interface ChatMessageItem {
    id: string;
    role: "user" | "assistant";
    content: string;
    tool_calls: ToolCallTrace[];
    created_at?: string;
    streaming?: boolean;
    error?: string | null;
}

export interface ChatHistoryResponse {
    session_id: string | null;
    count: number;
    messages: Array<{
        id: number;
        session_id: string;
        role: "user" | "assistant";
        content: string;
        tool_calls?: ToolCallTrace[];
        created_at: string;
    }>;
}

export interface CartItem {
    dish_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    prep_minutes: number;
    is_safe: boolean;
    unsafe_reasons: string[];
}

export interface CartState {
    restaurant_id: string | null;
    restaurant_name: string | null;
    restaurant_is_open: boolean;
    items: CartItem[];
    item_count: number;
    total_amount: number;
    eta_minutes: number;
    default_budget: number;
    within_budget: boolean;
    high_value_order: boolean;
    message?: string;
}

export interface OrderStatusStep {
    status: string;
    timestamp: string;
}

export interface OrderItemSummary {
    dish_id: string;
    name: string;
    quantity: number;
    unit_price?: number;
    line_total?: number;
}

export interface OrderSummary {
    order_id: string;
    restaurant_id: string;
    restaurant_name: string;
    status: string;
    total_amount: number;
    delivery_address: string;
    eta_minutes: number;
    estimated_remaining_minutes: number;
    can_cancel: boolean;
    status_history: OrderStatusStep[];
    items: OrderItemSummary[];
    created_at?: string;
}

export type ChatSSEEvent =
    | { event: "meta"; data: { session_id: string } }
    | { event: "token"; data: { text: string } }
    | {
        event: "tool_start";
        data: { id: string; name: string; args: Record<string, unknown> };
    }
    | {
        event: "tool_end";
        data: {
            id: string;
            name: string;
            args: Record<string, unknown>;
            is_error: boolean;
            error_code?: string | null;
            summary?: string;
            result?: unknown;
        };
    }
    | { event: "cart_update"; data: { cart: CartState } }
    | {
        event: "order_update";
        data: { order_id: string; status: string; order?: OrderSummary };
    }
    | { event: "error"; data: { error: string; message: string } }
    | {
        event: "done";
        data: {
            session_id: string;
            message_id: number;
            text: string;
            tool_calls: ToolCallTrace[];
        };
    };

export interface OrderPreview {
    confirmation_id: string;
    expires_at?: string;
    restaurant_id: string;
    restaurant_name: string;
    items: CartItem[];
    item_count?: number;
    subtotal?: number;
    delivery_fee?: number;
    taxes?: number;
    total_amount: number;
    eta_minutes: number;
    delivery_address: string;
    within_budget?: boolean;
    requires_high_value_confirmation: boolean;
    high_value_threshold?: number;
    confirmation_prompt?: string;
}