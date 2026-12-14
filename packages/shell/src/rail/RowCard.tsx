import { provenanceOf } from "../lineage/provenance.js";
import type { Preview } from "../types.js";
import { Tip } from "../ui/kit.js";

export function RowCard({
  children,
  displayName,
  name,
  preview,
  quiet,
}: {
  children: React.ReactNode;
  displayName: (title: string) => string;
  name: string;
  preview: Preview | undefined;
  quiet: boolean;
}) {
  const origin = quiet ? null : provenanceOf(preview);

  if (origin === null) return <>{children}</>;

  return (
    <Tip
      label={
        <>
          <span className="block text-white">{name}</span>
          {preview?.note ? (
            <span className="mt-0.5 block font-normal text-[#D1D5DB]">{preview.note}</span>
          ) : null}
          <span className="mt-1.5 block border-t border-white/10 pt-1.5 font-normal text-[#84848C]">
            {origin.basedOn === null ? null : (
              <span className="block">Variant of {displayName(origin.basedOn)}</span>
            )}
            {origin.askedFor === null ? null : (
              <span className="mt-0.5 block">You asked for “{origin.askedFor}”</span>
            )}
          </span>
        </>
      }
      side="right"
      wide
    >
      {children}
    </Tip>
  );
}
