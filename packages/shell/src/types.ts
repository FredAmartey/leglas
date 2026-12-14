export type Preview = {
  title: string;
  url: string;
  note?: string | undefined;
  tags: readonly string[];
  basedOn?: string | undefined;
  askedFor?: string | undefined;
  local?: boolean | undefined;
  branch?: string | undefined;
  file?: string | undefined;
  state?: BranchPreviewState | undefined;
};

export type BranchPhase = "checking out" | "installing" | "starting";

export type BranchPreviewState =
  | { status: "idle" }
  | { status: "starting"; phase: BranchPhase }
  | { status: "ready" }
  | { status: "failed"; reason: string };

export type ConfigPayload = {
  project: string;
  devServer: string;
  scanPreviews?: boolean;
  previews: Preview[];
  localDraftTitles?: string[] | undefined;
  localDraftRevision?: string | undefined;
  errors: string[];
  warnings?: string[];
  viewer?: ViewerInfo | undefined;
};

export type ShareScope = "direction" | "compare" | "rail";

export type ShareLayout = {
  order: string[];
  renames: Record<string, string>;
  collapsedFamilies: string[];
  compare: string | null;
  viewport: number | null;
};

export type ShareReach = "open" | "listed";

export type ViewerInfo = {
  scope: ShareScope;
  layout: ShareLayout;
};

export type TunnelProviderId = "cloudflared" | "ngrok";

export type TunnelState =
  | { status: "none" }
  | {
      status: "starting";
      provider: TunnelProviderId;
      url?: string | undefined;
      slow?: boolean | undefined;
    }
  | { status: "ready"; provider: TunnelProviderId; url: string }
  | { status: "failed"; provider: TunnelProviderId; reason: string; url?: string | undefined };

export type ShareGrant = {
  id: string;
  name: string;
  url: string | null;
  localUrl: string;
  viewers: number;
  createdAt: number;
  expiresAt: number;
};

export type ShareStatus = {
  id: string;
  scope: ShareScope;
  titles: string[];
  layout: ShareLayout;
  reach: ShareReach;
  routes: string[];
  refused: string[];
  sharePort: number;
  grants: ShareGrant[];
  tunnel: TunnelState;
  startedAt: number;
};

export type InstallKind = "npx" | "global" | "project" | "source";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export type Install = {
  kind: InstallKind;
  manager: PackageManager;
  command: string | null;
  root?: string | undefined;
};

export type Release = {
  version: string;
  title: string | null;
  url: string;
};

export type UpdatePhase =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "installing"; version: string }
  | { status: "waiting"; version: string }
  | { status: "restarting"; version: string }
  | { status: "failed"; version: string; reason: string };

export type UpdateStatus = {
  version: string;
  install: Install;
  latest: Release | null;
  checkedAt: string | null;
  checkError: string | null;
  skipped: string | null;
  available: boolean;
  phase: UpdatePhase;
  busy: boolean;
};
