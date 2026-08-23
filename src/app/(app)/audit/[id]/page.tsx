import { notFound } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { getAuditReportDetail } from "@/lib/audit-view";
import { AuditReportDetailView } from "@/components/audit/AuditReportDetail";

export default async function AuditReportDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRole("AUDITOR", "FINANCE", "ADMIN");
  const { id } = await params;

  const report = await getAuditReportDetail(id);
  if (!report) notFound();

  return <AuditReportDetailView report={report} />;
}
