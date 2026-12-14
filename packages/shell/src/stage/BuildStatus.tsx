import { ThinkingOrb } from "thinking-orbs";

import { MOOD } from "../ui/orb.js";

export function BuildStatus({
  phase,
  name,
}: {
  phase: "Planning" | "Building" | "Checking";
  name?: string;
}) {
  return (
    <div
      role="status"
      aria-label={name ? `Build status for ${name}` : "Build status"}
      className="build-status"
    >
      <ThinkingOrb aria-hidden="true" size={20} state={MOOD} theme="dark" />
      {phase}
    </div>
  );
}
