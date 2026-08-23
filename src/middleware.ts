import NextAuth from "next-auth";
import { NextResponse } from "next/server";
import { authConfig } from "@/auth.config";

// Edge runtime: use the Prisma-free authConfig directly (no import from
// @/auth, which pulls in Prisma-backed callbacks). Middleware only checks
// session presence — never roles, never Prisma.
const { auth } = NextAuth(authConfig);

export default auth((req) => {
  const isPublic =
    req.nextUrl.pathname.startsWith("/login") ||
    req.nextUrl.pathname.startsWith("/api/auth") ||
    req.nextUrl.pathname.startsWith("/api/twilio") ||
    req.nextUrl.pathname.startsWith("/api/health") ||
    req.nextUrl.pathname.startsWith("/branding-assets");
  if (!req.auth && !isPublic) {
    if (req.nextUrl.pathname.startsWith("/api")) {
      return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    }
    return NextResponse.redirect(new URL("/login", req.nextUrl));
  }
  return NextResponse.next();
});

export const config = { matcher: ["/((?!_next|favicon.ico).*)"] };
