import { type FormEvent, useState } from "react";
import { AlertCircle, Loader2, ShieldCheck, Sparkles } from "lucide-react";
import {
    ApiError,
    createEvalSession,
    loginWithPassword,
    signupAccount,
} from "../lib/api";
import type { AuthSession } from "../types";

type AuthMode = "demo" | "login" | "signup";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Pune"];
const ALLERGENS = ["peanut", "soy", "shellfish", "dairy", "gluten"];

interface AuthModalProps {
    onAuthenticated: (session: AuthSession) => void;
}

export default function AuthModal({ onAuthenticated }: AuthModalProps) {
    const [mode, setMode] = useState<AuthMode>("demo");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    // Shared profile fields
    const [city, setCity] = useState("Bengaluru");
    const [diet, setDiet] = useState("veg");
    const [allergens, setAllergens] = useState<string[]>(["peanut"]);
    const [budget, setBudget] = useState(500);

    // Email/password fields
    const [name, setName] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [address, setAddress] = useState("");

    function toggleAllergen(item: string) {
        setAllergens((prev) =>
            prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item],
        );
    }

    function switchMode(next: AuthMode) {
        setMode(next);
        setError(null);
    }

    async function handleSubmit(e: FormEvent) {
        e.preventDefault();
        setError(null);
        setBusy(true);

        try {
            let session: AuthSession;
            if (mode === "demo") {
                session = await createEvalSession({
                    city,
                    diet,
                    allergens,
                    budget: Math.max(100, Number(budget) || 500),
                });
            } else if (mode === "login") {
                session = await loginWithPassword(email.trim(), password);
            } else {
                session = await signupAccount({
                    name: name.trim(),
                    email: email.trim(),
                    password,
                    city,
                    address: address.trim(),
                    diet,
                    allergens,
                    default_budget: Math.max(100, Number(budget) || 500),
                });
            }
            onAuthenticated(session);
        } catch (err) {
            if (err instanceof ApiError) {
                setError(err.message);
            } else {
                setError("Unable to sign in right now. Make sure the backend is running.");
            }
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="flex flex-1 items-center justify-center overflow-y-auto px-4 py-8">
            <div className="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-2xl shadow-black/60">
                <div className="mb-5 space-y-2">
                    <div className="inline-flex items-center gap-1.5 rounded-full border border-brand/30 bg-brand-muted px-2.5 py-1 text-[11px] font-medium text-ink">
                        <Sparkles className="h-3 w-3 text-brand" />
                        Genie AI · MCP Powered
                    </div>
                    <h1 className="font-display text-2xl font-bold tracking-tight text-ink">
                        Start ordering with Genie
                    </h1>
                    <p className="text-xs leading-relaxed text-ink-muted">
                        Launch an instant test profile or sign in with your account. Every session gets
                        an isolated cart, allergen firewall, and locked delivery address.
                    </p>
                </div>

                {/* Mode Tabs */}
                <div className="mb-5 grid grid-cols-3 rounded-xl border border-line bg-canvas p-1">
                    {(
                        [
                            ["demo", "Quick Demo"],
                            ["login", "Sign In"],
                            ["signup", "Sign Up"],
                        ] as const
                    ).map(([id, label]) => (
                        <button
                            key={id}
                            type="button"
                            onClick={() => switchMode(id)}
                            className={`rounded-lg py-1.5 text-xs font-semibold transition ${mode === id
                                ? "bg-brand text-ink shadow-sm"
                                : "text-ink-muted hover:text-ink"
                                }`}
                        >
                            {label}
                        </button>
                    ))}
                </div>

                <form onSubmit={handleSubmit} className="space-y-4">
                    {mode === "signup" && (
                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-ink-muted">Full Name</label>
                            <input
                                type="text"
                                required
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                                placeholder="Aarav Sharma"
                                className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-brand focus:outline-none"
                            />
                        </div>
                    )}

                    {(mode === "login" || mode === "signup") && (
                        <>
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">Email</label>
                                <input
                                    type="email"
                                    required
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    placeholder="you@example.com"
                                    className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-brand focus:outline-none"
                                />
                            </div>
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">Password</label>
                                <input
                                    type="password"
                                    required
                                    minLength={6}
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    placeholder="••••••••"
                                    className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-brand focus:outline-none"
                                />
                            </div>
                        </>
                    )}

                    {mode === "signup" && (
                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-ink-muted">
                                Locked Delivery Address
                            </label>
                            <input
                                type="text"
                                required
                                value={address}
                                onChange={(e) => setAddress(e.target.value)}
                                placeholder="12 MG Road, Indiranagar"
                                className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-dim focus:border-brand focus:outline-none"
                            />
                        </div>
                    )}

                    {(mode === "demo" || mode === "signup") && (
                        <>
                            <div className="grid grid-cols-2 gap-3">
                                <div className="space-y-1.5">
                                    <label className="text-xs font-medium text-ink-muted">City</label>
                                    <select
                                        value={city}
                                        onChange={(e) => setCity(e.target.value)}
                                        className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
                                    >
                                        {CITIES.map((c) => (
                                            <option key={c} value={c}>
                                                {c}
                                            </option>
                                        ))}
                                    </select>
                                </div>

                                <div className="space-y-1.5">
                                    <label className="text-xs font-medium text-ink-muted">
                                        Budget (₹)
                                    </label>
                                    <input
                                        type="number"
                                        min={100}
                                        max={100000}
                                        step={50}
                                        value={budget}
                                        onChange={(e) => setBudget(Number(e.target.value))}
                                        className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
                                    />
                                </div>
                            </div>

                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">Diet</label>
                                <div className="grid grid-cols-2 gap-2">
                                    {(
                                        [
                                            ["veg", "Veg"],
                                            ["jain", "Jain"],
                                            ["eggetarian", "Eggetarian"],
                                            ["nonveg", "Non-Veg"],
                                        ] as const
                                    ).map(([val, label]) => (
                                        <button
                                            key={val}
                                            type="button"
                                            onClick={() => setDiet(val)}
                                            className={`rounded-xl border px-3 py-2 text-xs font-semibold transition ${diet === val
                                                ? "border-brand bg-brand-muted text-ink"
                                                : "border-line bg-canvas text-ink-muted hover:border-line-strong hover:text-ink"
                                                }`}
                                        >
                                            {label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">
                                    Allergens to Block
                                </label>
                                <div className="flex flex-wrap gap-1.5">
                                    {ALLERGENS.map((item) => {
                                        const active = allergens.includes(item);
                                        return (
                                            <button
                                                key={item}
                                                type="button"
                                                onClick={() => toggleAllergen(item)}
                                                className={`rounded-full border px-2.5 py-1 text-xs font-medium capitalize transition ${active
                                                    ? "border-warn/60 bg-warn/15 text-warn"
                                                    : "border-line bg-canvas text-ink-muted hover:border-line-strong hover:text-ink"
                                                    }`}
                                            >
                                                {active ? `No ${item}` : item}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        </>
                    )}

                    {error && (
                        <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2.5 text-xs text-warn">
                            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{error}</span>
                        </div>
                    )}

                    <button
                        type="submit"
                        disabled={busy}
                        className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand py-2.5 text-sm font-semibold text-ink transition hover:bg-brand-hover disabled:opacity-60"
                    >
                        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                        {mode === "demo"
                            ? "Launch Genie Session"
                            : mode === "login"
                                ? "Sign In"
                                : "Create Account"}
                    </button>

                    <p className="flex items-center justify-center gap-1.5 pt-1 text-[11px] text-ink-dim">
                        <ShieldCheck className="h-3.5 w-3.5 text-safe" />
                        Protected by server-side allergen &amp; ₹2,000 confirmation gates
                    </p>
                </form>
            </div>
        </div>
    );
}