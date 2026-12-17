# Integrations

- **NOVA Identity** (OIDC relying party, client `nova-logistics`): see
  identity-integration.md. External configuration: client registration,
  redirect URI allowlist, issuer/JWKS endpoints.
- **Email adapter**: SMTP via `SMTP_HOST/SMTP_PORT/SMTP_FROM`. Unconfigured
  ⇒ notifications are stored records and sends report `email_sent: false`,
  `email_status: "unconfigured"`. Nothing is claimed sent without SMTP.
- **Platform catalog**: the `nova-logistics` product-catalog entry is exposed
  at `GET /api/config` for registration in the NOVA platform portal; that
  registration is external configuration.
- **Not integrated / not claimed**: live GPS/telematics, carrier or
  customs-authority submission (BL/AWB/customs/Incoterms are record fields
  only), payment gateways, maps/routing engines. Rate cards and freight
  calculation are internal Decimal computation.
