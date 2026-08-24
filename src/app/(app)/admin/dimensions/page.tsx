import { requireRole } from "@/lib/authz";
import { listEntities, listDepartments } from "@/lib/dimensions";
import { getSettings, getExportConfigField } from "@/lib/settings";
import { DimensionsAdmin } from "@/components/DimensionsAdmin";
import { SageExportSettingsCard } from "@/components/SageExportSettingsCard";

export default async function AdminDimensionsPage() {
  await requireRole("ADMIN");
  const [entities, departments, settings] = await Promise.all([listEntities(), listDepartments(), getSettings()]);
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Sage dimensions</h1>
      <DimensionsAdmin
        initialEntities={entities.map((e) => ({ id: e.id, name: e.name, code: e.code, active: e.active, isDefault: e.isDefault }))}
        initialDepartments={departments.map((d) => ({ id: d.id, code: d.code, name: d.name, active: d.active }))}
      />
      <div className="mt-8">
        <SageExportSettingsCard
          initialTaxable={getExportConfigField(settings, "sage-intacct", "taxDetailTaxable")}
          initialExempt={getExportConfigField(settings, "sage-intacct", "taxDetailExempt")}
          initialBillNoTemplate={getExportConfigField(settings, "sage-intacct", "billNoTemplate")}
        />
      </div>
    </div>
  );
}
