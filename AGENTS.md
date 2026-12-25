# Repository Guidelines for Agents

## Pushing to GitHub (`origin/main`)

- **Every change merged to `main` must be pushed to `origin/main`** with a regular push (`git push origin main`). Never force-push (`--force` / `--force-with-lease`).
- **Pre-push privacy & secret check (mandatory)**: before pushing, verify that the tree to be pushed contains **no**:
  - API tokens, passwords, or private keys (`api_token.txt`, Bearer tokens, `sk-...`, etc.)
  - Private domains or Tailscale hostnames — public GitHub author name and repository URLs are fine
  - Personal machine paths (e.g. hardcoded user home directories) or private LAN addresses (e.g. RFC 1918 IPs)

Ensure your pre-push check returns no matches before running `git push origin main`.
