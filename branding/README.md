# Branding Directory

This directory contains the branding assets and configuration for the application. Clients can customize the appearance by providing their own files.

## Files

### theme.json
Configuration file containing branding metadata and color scheme:
- `productName` (string, required): The product display name (e.g., "Expenses", "Acme Expenses")
- `legalName` (string, required): The legal entity name (e.g., "Your Company", "Acme Corp")
- `footerText` (string, optional): Footer attribution text. Defaults to "© {legalName}"
- `colors` (object, optional): Brand color palette:
  - `primary` (hex, default: "#1e4d8c"): Primary brand color
  - `primaryForeground` (hex, default: "#ffffff"): Text color on primary background
  - `accent` (hex, default: "#d97706"): Accent color for secondary actions
  - `surface` (hex, default: "#f6f7f9"): Background color

### logo.svg or logo.png
Main application logo, served at `/branding-assets/logo`. Supports both SVG and PNG formats.

### logo-email.png
Email-specific logo (optional), served at `/branding-assets/logo-email.png`. PNG format only.

### favicon.ico or favicon.png
Favicon for browser tabs, served at `/branding-assets/favicon`. Supports both ICO and PNG formats.

### login-bg.jpg, login-bg.png, or login-bg.svg
Background image for login page, served at `/branding-assets/login-bg`. Supports JPEG, PNG, or SVG formats.

### emails/
Optional directory for email template overrides.

## Production Deployment

This directory is mounted as read-only in production containers. Changes require container restart, not rebuild. 

## Alternate Skins

Alternative branding configurations can live in sibling directories (e.g., `branding-acme/`, one per deployment/skin you maintain). Specify which to use via the `BRANDING_DIR` environment variable:

```bash
BRANDING_DIR=./branding-acme npm run dev
```

If not specified, defaults to `./branding`.

## Rule for contributors

Any page that renders branding (`getBranding()`) must be dynamically rendered (`export const dynamic = "force-dynamic"` or an equivalent dynamic API) — statically prerendered pages bake the build machine's branding into the image.
