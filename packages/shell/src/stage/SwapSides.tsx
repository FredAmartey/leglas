import { Tip } from "../ui/kit.js";

export function SwapSides({ boxHeight, onSwap }: { boxHeight: number | null; onSwap: () => void }) {
  return (
    <div
      className="group/swap absolute left-1/2 z-20 -translate-x-1/2 -translate-y-1/2"
      style={{ top: boxHeight === null ? 24 : `max(16px, calc(50% - ${boxHeight / 2 + 5}px))` }}
    >
      <Tip label="Swap sides">
        <button
          type="button"
          aria-label="Swap sides"
          className="flex h-8 w-10 items-center justify-center rounded-full border border-white/10 bg-[#252529] text-[#E8EAED] opacity-0 shadow-md transition-opacity duration-100 group-hover/swap:opacity-100 group-has-[[data-pane-label]:hover]/stage:opacity-100 hover:bg-[#37373D] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-white active:scale-95 motion-reduce:transition-none [@media(hover:none)]:opacity-100"
          onClick={onSwap}
        >
          <svg
            aria-hidden
            width="16"
            height="16"
            viewBox="0 0 16 16"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          >
            <path d="M2 5h12l-3-3m3 9H2l3 3" />
          </svg>
        </button>
      </Tip>
    </div>
  );
}
