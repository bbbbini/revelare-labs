import { Suspense } from "react";
import { RunningAvatarLoader } from "@/features/agents/components/RunningAvatarLoader";
import { AgentStoreProvider } from "@/features/agents/state/store";
import { OfficeScreen } from "@/features/office/screens/OfficeScreen";
import { ResearchLabPreviewScreen } from "@/features/research-lab/ResearchLabPreviewScreen";
import { researchLabAssetsAvailable } from "@/lib/office/researchLabAssets";

export const dynamic = "force-dynamic";

const ENABLED_RE = /^(1|true|yes|on)$/i;

const readDebugFlag = (value: string | undefined): boolean => {
  const normalized = (value ?? "").trim();
  if (!normalized) return true;
  return ENABLED_RE.test(normalized);
};

function OfficeLoadingFallback() {
  return (
    <div
      className="flex h-full w-full items-center justify-center bg-background"
      aria-label="Loading office"
      role="status"
    >
      <div className="flex flex-col items-center gap-3">
        <RunningAvatarLoader
          size={28}
          trackWidth={76}
          label="Loading..."
          labelClassName="text-muted-foreground"
        />
      </div>
    </div>
  );
}

type OfficePageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function OfficePage({ searchParams }: OfficePageProps) {
  const params = await searchParams;
  if (params.uiPreview === "1") return <ResearchLabPreviewScreen />;
  const showHermesConsole = readDebugFlag(process.env.DEBUG);
  const defaultRenderMode = await researchLabAssetsAvailable() ? "lab" : "2d";

  return (
    <AgentStoreProvider>
      <Suspense fallback={<OfficeLoadingFallback />}>
        <OfficeScreen showHermesConsole={showHermesConsole} defaultRenderMode={defaultRenderMode} />
      </Suspense>
    </AgentStoreProvider>
  );
}
