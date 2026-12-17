# NOVA Identity integration

NOVA Logistics is a relying party of NOVA Identity with client
`nova-logistics` and audience `nova-logistics` (scopes `openid profile email`).
Registering the client and the product-catalog entry (exposed read-only at
`GET /api/config`) in the platform portal is external configuration; no
nova-platform API contract is assumed.

- Flow: authorization code + PKCE S256. `GET /api/auth/sso/config` (alias
  `/api/identity/config`) returns the authorize URL, state, nonce and code
  verifier. Redirect URIs must match the exact `IDENTITY_REDIRECT_URIS`
  allowlist — no wildcards.
- `POST /api/auth/sso/callback` exchanges the code at the discovered token
  endpoint and validates the ID token: OIDC discovery, JWKS RS256 signature,
  `iss`, `aud`, `exp`, `nonce`, `kid`. Alg confusion and unknown kids are
  rejected.
- A central account alone grants **no access**: a new `(iss, sub)` user is
  created pending with no company and no role. An owner/admin assigns company
  + role explicitly (`POST /api/users/{id}/assign`). Authorization thereafter
  is this product's own RBAC plus the company `logistics` entitlement.
- Logout revokes the Identity refresh token (`POST /api/auth/sso/logout`).
- If Identity is unreachable, SSO endpoints return 503; existing local
  sessions remain valid until expiry and local email/password login remains
  available as fallback.
- Configuration: `IDENTITY_ISSUER`, `IDENTITY_CLIENT_ID`,
  `IDENTITY_AUDIENCE`, `IDENTITY_CLIENT_SECRET`, `IDENTITY_JWKS_URL`,
  `IDENTITY_REDIRECT_URIS`. Empty issuer = local login only.
