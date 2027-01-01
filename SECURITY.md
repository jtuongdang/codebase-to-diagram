# Security policy

## Report a security issue

[Send a private vulnerability report](https://github.com/jtuongdang/codebase-to-diagram/security/advisories/new).
Include the package version or commit, Node.js version, operating system, expected behavior and observed impact. Use a small synthetic project to reproduce the issue. Remove tokens, credentials, customer data and private source code. Keep sensitive reports out of public issues.

The current release on npm and the default branch are the primary targets for fixes. For an older version, include whether the issue still occurs on the current version if you can test it safely.

## Data handling

The installed scanner reads files locally. It uses Git to list files when available and parses source, migrations and deployment configuration. It has no telemetry or upload step. Installing packages, running npx for the first time and setting up the GitHub Action can contact registries and GitHub.

The scanner skips .env credentials. It can read example, sample and template files to identify variable names. It processes configuration values such as Compose connection strings in memory. Treat the object returned by the programmatic analyze API as private. Use jsonReport for a narrower report.

The explain command prints structured evidence and file locations. Reports and diagrams can still contain paths, service names, route segments, database identifiers and other application metadata. Keep secrets out of these identifiers. Review logs, baselines, annotations and artifacts before sharing them. Store outputs outside a public working tree unless publication is intentional.

## Running in CI

- Use a disposable runner for untrusted changes. Limit the job token to read-only repository contents and disable persisted checkout credentials.
- Use the pull_request event for untrusted PRs. Keep deployment credentials and production services out of the job.
- Pin third-party actions to reviewed commit SHAs. Review changes to the workflow, configuration, ignore list and baseline.
- The action writes annotations to the workflow log and saves its SVG on the runner. Choose artifact access and retention deliberately.
- Use trusted output directories. Apply time and memory limits when processing large or untrusted projects. Static analysis does not isolate the parser from its input.
