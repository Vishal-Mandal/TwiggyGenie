interface GenieOrbProps {
    size?: "hero" | "avatar";
    thinking?: boolean;
    className?: string;
}

export default function GenieOrb({
    size = "hero",
    thinking = false,
    className = "",
}: GenieOrbProps) {
    const dimClass =
        size === "hero"
            ? "h-[124px] w-[124px] sm:h-[144px] sm:w-[144px]"
            : "genie-orb--avatar h-[30px] w-[30px]";

    return (
        <div
            aria-hidden="true"
            className={`genie-orb shrink-0 ${dimClass} ${thinking ? "genie-orb--thinking" : ""
                } ${className}`}
        >
            <div className="genie-orb-core" />
            <div className="genie-orb-rim" />
            <div className="genie-orb-spec" />
        </div>
    );
}