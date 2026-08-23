import { requireRole } from "@/lib/authz";
import { ConfigurationPanel } from "@/components/admin/ConfigurationPanel";

// Plan: OSS "Spec A" Task 9 — UI for /api/admin/config (Task 8): export/import the whole
// provisionable config as a JSON bundle, or just categories as a CSV. ADMIN-only, same gate as
// every other admin/* page.
export default async function AdminConfigurationPage() {
  await requireRole("ADMIN");
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Configuration</h1>
      <ConfigurationPanel />
    </div>
  );
}
