import { useState } from "react";
import {
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    Loader2,
    ShieldAlert,
    Wrench,
} from "lucide-react";
import type { ToolCallTrace } from "../types";

interface ToolCallCardProps {
    trace: ToolCallTrace;
}

export default function ToolCallCard({ trace }: ToolCallCardProps) {
    const [open, setOpen] = useState(false);

    const isRunning = trace.status === "running";
    const isError = !isRunning && trace.is_error;

    return (
        <div
            className={`overflow-hidden rounded-xl border text-xs transition ${isError
                    ? "border-warn/40 bg-warn/5"
                    : isRunning
                        ? "border-brand/35 bg-surface"
                        : "border-line bg-surface"
                }`}
        >
            <button
                type="button"
                onClick={() => setOpen((prev) => !prev)}
                className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-surface-elev/60"
            >
                {isRunning ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-brand" />
                ) : isError ? (
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warn" />
                ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-safe" />
                )}

                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-canvas px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink">
                    <Wrench className="h-2.5 w-2.5 text-ink-dim" />
                    {trace.name}
                </span>

                {isError && trace.error_code && (
                    <span className="shrink-0 rounded bg-warn/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-warn">
                        {trace.error_code}
                    </span>
                )}

                <span
                    className={`min-w-0 flex-1 truncate ${isError ? "text-warn/90" : "text-ink-muted"
                        }`}
                >
                    {isRunning
                        ? "Calling MCP tool…"
                        : trace.summary || "Completed"}
                </span>

                {open ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
                )}
            </button>

            {open && (
                <div className="space-y-2.5 border-t border-line bg-canvas/70 p-3">
                    <div>
                        <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-dim">
                            Arguments
                        </p>
                        <pre className="max-h-40 overflow-auto rounded-lg border border-line bg-canvas p-2 font-mono text-[11px] text-ink-muted">
                            {JSON.stringify(trace.args ?? {}, null, 2)}
                        </pre>
                    </div>

                    {trace.result !== undefined && trace.result !== null && (
                        <div>
                            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-ink-dim">
                                Result
                            </p>
                            <pre className="max-h-56 overflow-auto rounded-lg border border-line bg-canvas p-2 font-mono text-[11px] text-ink-muted">
                                {typeof trace.result === "string"
                                    ? trace.result
                                    : JSON.stringify(trace.result, null, 2)}
                            </pre>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}