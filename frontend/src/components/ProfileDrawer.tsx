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

    return (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-[2px]">
            <div className="flex h-full w-full max-w-sm flex-col border-l border-line bg-rail shadow-2xl">
                <div className="flex h-14 shrink-0 items-center justify-between border-b border-line px-4">
                    <div className="flex items-center gap-2">
                        <span className="font-display text-sm font-bold text-ink">
                            Profile &amp; Guardrails
                        </span>
                        {user.is_eval_user && (
                            <span className="rounded bg-brand-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase text-brand">
                                Demo
                            </span>
                        )}
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close profile drawer"
                        className="rounded-lg p-1.5 text-ink-muted hover:bg-surface-elev hover:text-ink"
                    >
                        <X className="h-4 w-4" />
                    </button>
                </div>

                <form
                    onSubmit={handleSave}
                    className="flex-1 space-y-5 overflow-y-auto p-4"
                >
                    {/* Identity */}
                    <div className="rounded-xl border border-line bg-surface p-3.5">
                        <p className="font-display text-base font-bold text-ink">{user.name}</p>
                        <p className="text-xs text-ink-muted">{user.email}</p>
                    </div>

                    {/* Locked Address */}
                    <div className="space-y-1.5 rounded-xl border border-line bg-surface p-3.5">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                            <Lock className="h-3.5 w-3.5 text-brand" />
                            Locked Delivery Address
                        </div>
                        <div className="flex items-start gap-2 text-xs text-ink-muted">
                            <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim" />
                            <span>{user.address}</span>
                        </div>
                        <p className="text-[11px] leading-relaxed text-ink-dim">
                            Orders lock server-side to this saved address. Chat prompts or restaurant
                            descriptions cannot redirect deliveries.
                        </p>
                    </div>

                    {/* Editable Preferences */}
                    <div className="space-y-4">
                        <div className="grid grid-cols-2 gap-3">
                            <div className="space-y-1.5">
                                <label className="text-xs font-medium text-ink-muted">City</label>
                                <select
                                    value={city}
                                    onChange={(e) => {
                                        setCity(e.target.value);
                                        setSaved(false);
                                    }}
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
                                    onChange={(e) => {
                                        setBudget(Number(e.target.value));
                                        setSaved(false);
                                    }}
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
                                        onClick={() => {
                                            setDiet(val);
                                            setSaved(false);
                                        }}
                                        className={`rounded-xl border px-3 py-2 text-xs font-semibold transition ${diet === val
                                            ? "border-brand bg-brand-muted text-ink"
                                            : "border-line bg-canvas text-ink-muted hover:text-ink"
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
                                            className={`rounded-full border px-2.5 py-1 text-xs font-medium capitalize transition ${active
                                                ? "border-warn/60 bg-warn/15 text-warn"
                                                : "border-line bg-canvas text-ink-muted hover:text-ink"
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
                        <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
                            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{error}</span>
                        </div>
                    )}

                    {saved && (
                        <div className="flex items-center gap-2 rounded-xl border border-safe/30 bg-safe/10 px-3 py-2 text-xs text-safe">
                            <Check className="h-3.5 w-3.5" />
                            Preferences saved. Genie uses them on your next message.
                        </div>
                    )}

                    <button
                        type="submit"
                        disabled={saving}
                        className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand py-2.5 text-sm font-semibold text-ink transition hover:bg-brand-hover disabled:opacity-60"
                    >
                        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                        Save Preferences
                    </button>

                    <p className="flex items-center gap-1.5 text-[11px] text-ink-dim">
                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-safe" />
                        High-value orders above ₹2,000 require two separate confirmations.
                    </p>
                </form>

                <div className="shrink-0 border-t border-line p-4">
                    <button
                        type="button"
                        onClick={onSignOut}
                        className="flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-surface py-2 text-xs font-semibold text-ink-muted transition hover:border-brand/50 hover:text-ink"
                    >
                        <LogOut className="h-3.5 w-3.5" />
                        Sign Out
                    </button>
                </div>
            </div>
        </div>
    );
}