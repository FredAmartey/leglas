import { P, PIcon } from "../ui/kit.js";

const ideas = [
  {
    label: "Simplify the layout",
    request:
      "Give the main task more space. Group secondary actions and reduce competing detail. Keep the same content, features and brand.",
    path: "M3 4.5h14v11H3z M6 8h8 M6 11h5",
  },
  {
    label: "Make it bolder",
    request:
      "Rebuild the layout around one bold focal point. Try an asymmetric composition, stronger type and a clear primary action. Use the existing assets and keep every feature.",
    path: "M3 4.5h14v11H3z M11 5v10 M11 10h6",
  },
];

const action =
  "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium text-[#D1D5DB] hover:bg-white/[0.06] hover:text-white focus-visible:outline focus-visible:outline-1 focus-visible:outline-white/70";

export function FirstComparison({
  onCompare,
  onDraft,
}: {
  onCompare: (() => void) | null;
  onDraft: (text: string) => void;
}) {
  return (
    <section aria-label="Start a comparison" className="mt-3 border-t border-white/[0.08] pt-2">
      {onCompare ? (
        <button type="button" className={action} onClick={onCompare}>
          <PIcon d={P.split} size={16} />
          Compare side by side
        </button>
      ) : (
        <>
          <p className="px-2.5 pt-1 text-xs font-medium text-[#E8E8EA]">Try another direction</p>
          <p className="mb-1 mt-1 px-2.5 text-[11px] leading-4 text-[#A4A4AE]">
            Pick an idea to edit below. Your original stays in place.
          </p>
          {ideas.map(({ label, request, path }) => (
            <button key={label} type="button" className={action} onClick={() => onDraft(request)}>
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
              >
                <path d={path} />
              </svg>
              {label}
            </button>
          ))}
        </>
      )}
    </section>
  );
}
