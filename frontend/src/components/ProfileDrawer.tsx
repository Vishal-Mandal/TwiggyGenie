import { type FormEvent, useState } from "react";
import {
    AlertCircle,
    Check,
    Loader2,
    Lock,
    LogOut,
    MapPin,
    ShieldCheck,
    X,
} from "lucide-react";
import { ApiError, updateProfile } from "../lib/api";
import type { UserProfile } from "../types";

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Pune"];
const ALLERGENS = ["peanut", "soy", "shellfish", "dairy", "gluten"];

interface ProfileDrawerProps {
    token: string;
    user: UserProfile;
    onClose: () => void;
    onUpdated: (user: UserProfile) => void;
    onSignOut: () => void;
}

export default function ProfileDrawer({
    token,
    user,
    onClose,
    onUpdated,
    onSignOut,
}: ProfileDrawerProps) {
    const [city, setCity] = useState(user.city);
    const [diet, setDiet] = useState(user.diet);
    const [allergens, setAllergens] = useState<string[]>(user.allergens ?? []);
    const [budget, setBudget] = useState(user.default_budget);
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [error, setError] = useState<string | null>(null);

    function toggleAllergen(item: string) {
        setSaved(false);
        setAllergens((prev) =>
            prev.includes(item) ? prev.filter((a) => a !== item) : [...prev, item],
        );
    }

    async function handleSave(e: FormEvent) {
        e.preventDefault();
        setSaving(true);
        setSaved(false);
        setError(null);
        try {
            const updated = await updateProfile(token, {
                city,
                diet,
                allergens,
                default_budget: Math.max(100, Number(budget) || 500),
            });
            onUpdated(updated);
            setSaved(true);
        } catch (err) {
            setError(
                err instanceof ApiError ? err.message : "Could not update profile.",
            );
        } finally {
            setSaving(false);
        }
    }

    const userInitial = (user.name.trim()[0] || "U").toUpperCase();

    return (
        <div className="fixed inset-0 z-50 flex justify-end">
            <button
                type="button"
                aria-label="Close profile backdrop"
                onClick={onClose}
                className="flex-1 bg-black/25 backdrop-blur-[2px]"
            />

            <div className="flex h-full w-full max-w-sm flex-col border-l border-line bg-rail shadow-2xl">
                <div className="flex h-16 shrink-0 items-center justify-between border-b border-line px-5">
                    <div className="flex items-center gap-2">
                        <span className="font-display text-sm font-bold tracking-tight text-ink">
                            Profile &amp; Guardrails
                        </span>
                        {user.is_eval_user && (
                            <span className="rounded-full bg-brand-muted px-2 py-0.5 text-[10px] font-semibold uppercase text-brand">
                                Demo
                            </span>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close profile drawer"
                        className="flex h-8 w-8 items-center justify-center rounded-full text-ink-dim transition hover:bg-surface-elev hover:text-ink"
                    >
                        <X className="h-4 w-4" />
                    </button>
                </div>

                <form
                    onSubmit={handleSave}
                    className="flex-1 space-y-5 overflow-y-auto p-5"
                >
                    {/* Identity */}
                    <div className="flex items-center gap-3 rounded-2xl border border-line bg-canvas p-3.5">
                        <div
                            aria-hidden="true"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-ink font-display text-sm font-bold text-white"
                        >
                            {userInitial}
                        </div>
                        <div className="min-w-0">
                            <p className="truncate font-display text-sm font-bold text-ink">
                                {user.name}
                            </p>
                            <p className="truncate text-xs text-ink-muted">{user.email}</p>
                        </div>
                    </div>

                    {/* Locked Delivery Address */}
                    <div className="space-y-1.5 rounded-2xl border border-line bg-canvas p-3.5">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                            <Lock className="h-3.5 w-3.5 text-brand" />
                            Locked Delivery Address
                        </div>
                        <div className="flex items-start gap-2 text-xs text-ink-muted">
                            <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim" />
                            <span>{user.address}</span>
                        </div>
                        <p className="text-[11px] leading-relaxed text-ink-dim">
                            Orders lock server-side to this saved address. Chat prompts or
                            restaurant descriptions cannot redirect deliveries.
                        </p>
                    </div>

                    {/* Editable Preferences */}
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">
                                    City
                                </label>
                                <select
                                    value={city}
                                    onChange={(e) => {
                                        setCity(e.target.value);
                                        setSaved(false);
                                    }}
                                    className="w-full rounded-xl border border-line-strong bg-white px-3 py-2 text-sm text-ink focus:border-brand focus:outline-none"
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
                                    onChange={(e) => {
                                        setBudget(Number(e.target.value));
                                        setSaved(false);
                                    }}
                                    className="w-full rounded-xl border border-line-strong bg-white px-3 py-2 text-sm text-ink tabular-nums focus:border-brand focus:outline-none"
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
                                        onClick={() => {
                                            setDiet(val);
                                            setSaved(false);
                                        }}
                                        className={`rounded-full border px-3 py-2 text-xs font-semibold transition ${diet === val
                                                ? "border-ink bg-ink text-white"
                                                : "border-line-strong bg-white text-ink-muted hover:border-ink/40 hover:text-ink"
                                            }`}
                                    >
                                        {label}
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-xs font-medium text-ink-muted">
                                Allergen Firewall
                            </label>
                            <div className="flex flex-wrap gap-1.5">
                                {ALLERGENS.map((item) => {
                                    const active = allergens.includes(item);
                                    return (
                                        <button
                                            key={item}
                                            type="button"
                                            onClick={() => toggleAllergen(item)}
                                            className={`rounded-full border px-3 py-1 text-xs font-medium capitalize transition ${active
                                                    ? "border-brand/35 bg-brand-muted text-brand"
                                                    : "border-line-strong bg-white text-ink-muted hover:border-ink/35 hover:text-ink"
                                                }`}
                                        >
                                            {active ? `No ${item}` : item}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    </div>

                    {error && (
                        <div className="flex items-start gap-2 rounded-xl border border-warn/30 bg-amber-50 px-3 py-2 text-xs text-warn">
                            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{error}</span>
                        </div>
                    )}

                    {saved && (
                        <div className="flex items-center gap-2 rounded-xl border border-safe/25 bg-green-50 px-3 py-2 text-xs font-medium text-safe">
                            <Check className="h-3.5 w-3.5 shrink-0" />
                            Preferences saved. Genie uses them on your next message.
                        </div>
                    )}

                    <button
                        type="submit"
                        disabled={saving}
                        className="flex w-full items-center justify-center gap-2 rounded-full bg-ink py-2.5 text-sm font-semibold text-white transition hover:bg-black/85 disabled:opacity-60"
                    >
                        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                        Save Preferences
                    </button>

                    <p className="flex items-center gap-1.5 text-[11px] text-ink-dim">
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-safe" />
                        High-value orders above ₹2,000 require two separate confirmations.
                    </p>
                </form>

                <div className="shrink-0 border-t border-line p-5">
                    <button
                        type="button"
                        onClick={onSignOut}
                        className="flex w-full items-center justify-center gap-2 rounded-full border border-line-strong bg-white py-2.5 text-xs font-semibold text-ink-muted transition hover:border-brand/40 hover:text-brand"
                    >
                        <LogOut className="h-3.5 w-3.5" />
                        Sign Out
                    </button>
                </div>
            </div>
        </div>
    );
}