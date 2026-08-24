// Back-compat shim (Spec E Task 8). The accounting-export logic moved to
// src/app/api/finance/accounting-export/route.ts, where the POST now dispatches through the
// ACTIVE export adapter instead of calling buildSageExport directly. This path stays alive,
// byte-for-byte behaviourally identical, only because the finance UI (SageExport.tsx) still
// POSTs/GETs here — Task 9 moves the UI to the new path, after which this file can be deleted.
//
// Re-export (not a 308 redirect) is deliberate: a method-preserving 308 would force the
// browser fetch to re-send the POST body to the new URL, and would be confusing to point at
// /api/finance/export (a *different* feature). Re-exporting the handlers runs the exact same
// GET/POST here, so POST semantics (body, ?reexport=1 query, streamed CSV response) are
// preserved with zero redirect fragility.
export { GET, POST } from "@/app/api/finance/accounting-export/route";
