import "next-auth";
import "next-auth/jwt";

declare module "next-auth" {
  interface Session {
    user: { id: string; role: "EMPLOYEE" | "FINANCE" | "ADMIN" | "AUDITOR"; name?: string | null; email?: string | null };
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    userId?: string;
    role?: "EMPLOYEE" | "FINANCE" | "ADMIN" | "AUDITOR";
  }
}
