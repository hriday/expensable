import { redirect } from "next/navigation";

// Spec E Task 9: this page moved to /finance/export (target-agnostic accounting export UI).
// Kept as a redirect so any bookmarked/linked /finance/sage URL keeps working.
export default function FinanceSagePage() {
  redirect("/finance/export");
}
