# Security policy

## Reporting a vulnerability

Report a suspected vulnerability **privately**. Do not open a public issue, pull
request or discussion for it.

- Use GitHub private vulnerability reporting: the **Security** tab of the
  repository, then **Report a vulnerability**.
- Private contact address: `[PLACEHOLDER: the maintainer fills in a private
  address before release; none is published yet]`.

Include the version (`shrk --version`), what you ran, and what you observed.

## Supported versions

Only the latest alpha release is supported. Fixes ship in a new alpha.

## Trust model

Running `shrk` or `shrk mcp serve` executes the repository's config and
knowledge files and every installed package that declares a `sharkcraft` field.
Do not run it in an untrusted checkout. See [`docs/security.md`](docs/security.md)
for the full list of boundaries and known limitations.
