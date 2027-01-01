# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `0.1.x` | Yes |

## Reporting a Vulnerability

Memory Portal handles private personal memory stores, team Bearer tokens, `/admin` session cookies, and secret-filtering guards. **Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report them privately via one of:

1. **GitHub Security Advisories** (preferred): open a private vulnerability report in the repository's **Security → Advisories** tab.
2. **Email**: send details to `suyuan919@gmail.com` with subject `[Security] memory-portal: <short summary>`.

Please include:
- Affected package (`memory-portal` or `memory-portal-team-server`) and version
- Reproduction steps or proof of concept
- Potential impact and any suggested remediation

We will acknowledge receipt within 72 hours and coordinate a fix and disclosure timeline with you.

## Security Boundaries to Keep in Mind

- Never expose `memory-portal-team-server --preview` outside numeric loopback (`127.0.0.1` / `::1`).
- Keep `allowRegistration: false` in production unless your server is strictly inside a trusted private network.
- Serve non-loopback `/v4` and `/admin` traffic only behind HTTPS, and store tokens exclusively in environment variables (`tokenEnvs` / `admin.credentials[].tokenEnv`), never in JSON config files.
- Back up SQLite data directories under restrictive OS permissions; they contain user memory content and evidence excerpts.
