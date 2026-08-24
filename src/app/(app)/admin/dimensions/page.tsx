import { requireRole } from "@/lib/authz";
import { listEntities, listDepartments } from "@/lib/dimensions";
import { getSettings } from "@/lib/settings";
import { exportSettingsCardProps } from "@/lib/export/settings-card-props";
import { DimensionsAdmin } from "@/components/DimensionsAdmin";
import { ExportSettingsCard } from "@/components/finance/ExportSettingsCard";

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
        <ExportSettingsCard {...exportSettingsCardProps(settings)} />
      </div>
    </div>
  );
}
