# package-distribution

Shared distribution automation for vmvarela projects (Homebrew, APT, RPM, APK, Nix, Scoop, npm, AUR, WinGet).

Project repositories build, package and publish a complete GitHub release. This repository owns the channel catalog and the receiver automation that consumes those releases.

Status: bootstrap. No channel is published yet; the APT publisher, its shadow mode and comparison are implemented and tested locally and in CI.

## Receiver contract v2 (opt-in)

The shared reusable workflow `.github/workflows/receiver-v2.yml` accepts
one package/distribution channel from an explicitly authorized
`repository_dispatch` event `distribute-package`. It validates the
actor allowlist (comma-separated personal and bot logins), exact channel,
stable version, destination and bounded catalog JSON SHA-256. The CLI
also supplies the exact SHA-256 of the release checksum manifest. The
receiver downloads the exact release once, checks that manifest digest,
and passes the same verified source directory to the publisher. A single
channel catalog is valid without a dummy APT route.

A receiver installs a short caller once, pinning this workflow and the
publisher code to a reviewed full commit SHA. Every new package is then
supplied as a catalog envelope by the distributor; no new catalog commit
or per-package receiver PR is required. Existing legacy receivers and
their scheduled sync remain unchanged until explicitly migrated.

The workflow invokes the same APT/RPM/APK/Nix/Scoop publisher scripts.
Signed package repositories keep their existing GPG/APK keys, Pages
deployment, package-manager verification and durable state. The signed
receiver currently requires a native amd64/x86_64 package for that
installation probe. Nix can initialize a shared dynamic flake for a new
receiver; existing flakes must migrate once to the template, preserving
any package-specific `package.nix` files. Scoop and Nix retain the other
packages and commit the candidate manifest/state together. Same-version
content changes are refused and repeated partial architecture releases
are no-ops.

This is a stable-track contract. Preview version semantics and
registry-specific publishers remain follow-up work. Caller migration,
repository credentials, Pages and existing Nix flake migration require
explicit review. A successful dispatch is not publication; the
distributor rechecks state and retries canceled/missed events. The
workflow concurrency serializes destination writes, but it does not
guarantee delivery of every pending event.

Do not switch existing production receivers until the contract has been
exercised in a disposable target with the appropriate signature and
installation checks. CI invokes the same reusable staging job in read-only simulation with
isolated Scoop and Nix fixtures; promotion is skipped and no artifacts
are uploaded by simulation. Local tests also exercise altered checksum
manifest rejection and the real signed APT fixture in hosted CI. CI never
publishes to user repositories or registries.

## Native registry receiver v2 (opt-in)

The `scripts/templates/native-receiver.yml` is installed once as a **direct**
`.github/workflows/update-native.yml` workflow in the distributor repository.
Its shared `native-stage-v2.yml` job uses the same native package scripts,
downloaded checksum snapshot and exact verified LICENSE. All configured
supplemental notices, source and per-target relinking objects are verified
and retained. The candidate archive preserves executables and symlinks.

The npm and PyPI publication jobs run in the direct workflow, not a called
workflow: PyPI Trusted Publishing currently does not support a reusable
publisher workflow ([official documentation](https://docs.pypi.org/trusted-publishers/troubleshooting/#reusable-workflows-on-github)),
and npm's trusted publisher is matched to the calling workflow. Register
the distributor repository, `update-native.yml` and the respective
`npm` / `pypi` environment once per package with the registry. Never
copy persistent publication tokens into producing projects.

For public registry packages, compare npm tarball integrity and PyPI
wheel filenames and hashes before publishing. A matching existing release
is a no-op; a conflicting or yanked file fails. A partial PyPI upload can
resume only if every existing file matches. Verify the resulting registry
state before recording its digest. Native staging fixes ZIP timestamps so
a repeat produces identical wheel bytes.

OCI uses the existing OCI publisher, with an opt-in immutable checksum and
catalog binding attached to the index. Inspect the exact version before
pushing, reject already-existing unbound/conflicting versions, and
reconcile only the digest of the verified version. Stable `latest`
promotion remains gated by GitHub's latest stable release; testing and
unstable versions never modify it. Grant the distributor repository write
access to the GHCR package once if it is linked to another repo.

The registry envelope is sent via `distribute-native`; it identifies one
channel, source, version and track, exact checksums and catalog. Only
stable npm/PyPI and stable/testing/unstable OCI are supported here.
Receipt state records the actual verified registry bytes under
`state/native/<channel>/<project>/<version>.json`. A successful workflow
dispatch or staging is not publication. No CI simulation publishes or
creates an external package; hosted simulation uses the actual reusable
stage for npm, PyPI and OCI with isolated binary/LICENSE/relink fixtures.

## APT receiver (local)

`scripts/apt-publish.mjs` builds a signed APT site for one catalog entry from a verified stable release. It verifies every asset against the checksum file and the `.deb` control metadata before writing anything, keeps the current and previous version per package and architecture in the pool, and writes the site to `--out`, with a `.complete` marker last. The index lists only the newest version of each package and architecture. Publication to the destination is outside this script.

```sh
GPG_KEY_ID=<key> node scripts/apt-publish.mjs --catalog catalog/sql-pipe.json --version X.Y.Z \
  --source <dir> --out <new-dir> --state <state-root> --release-date YYYY-MM-DD [--shadow] [--force]
```

- `--origin`, `--label` and `--description` set the Release repository fields; they default to `vmvarela`, `vmvarela` and `vmvarela APT repository`.
- `--state` is the durable state root, read-only (layout in `docs/receivers.md`, section 3a). The run carries forward every other package in it, so a sql-pipe run keeps ghoten and vice versa.
- The candidate state is written beside the site as `<out>.state/`. Promotion, outside this script, replaces the state root with it.
- `--shadow` builds the same candidate and refuses an `--out` inside the state root. It never deploys and never writes the state root. Use it with `scripts/apt-compare.mjs`.
- `--source github` downloads the release assets from the GitHub API (tag `vX.Y.Z`). It refuses draft and prerelease releases. Unit tests cover these checks with a stubbed `fetch`; it has not run against the live API in this repository.
- Exit codes: `1` tool or usage error, `2` version refused (older, or same version with different content), `3` verification failed.
- Requires `dpkg-deb` (metadata) and `gpg` (signing). Missing tools fail; checks are never skipped.
- Same version with identical content is a `noop`: live mode exits 0 without writing. Shadow mode still builds a candidate site and candidate state for comparison, without changing the durable state root. `--force` rebuilds and signs the site even for a `noop`, for regenerating a published site after a publisher change.
- Duplicate architectures are always rejected. Without `--test-subset`, the set must be exactly the catalog architectures (four for sql-pipe, `amd64,arm64` for ghoten).

Test-only exception: `--arches amd64 --test-subset` publishes a partial architecture set. Production runs must use all catalog architectures.

`scripts/apt-compare.mjs --candidate <site> --live <site>` compares the per-architecture `Packages` entries (package, version, all control fields, with missing and empty values treated as equal and hash fields excluded) and the `Release` headers (except `Date`). It does not compare the Release hashed file lists across sites: each site must list both `Packages` and `Packages.gz` for every architecture in its Release, serve every listed file with the listed size and SHA-256 (except `Release`, `InRelease` and `Release.gpg`, which the signature covers), and each `Packages.gz` must decompress to the site's own `Packages`. It checks candidate pool files against the index and retained files against the `<candidate>.state/` manifests, and verifies `Release.gpg` and `InRelease` against the live `key.asc` in an isolated keyring. It prints up to 50 differences and exits `3` on any difference or verification failure.

Tests: `node --test test/apt-publish.test.mjs` skips the signing and metadata cases when `dpkg-deb` or `gpg` is missing. Set `APT_PUBLISH_TEST_REQUIRE_TOOLS=1` to fail instead; CI always sets it, and the macOS host fails without `dpkg-deb`.

`scripts/fetch-e2e-debs.sh` downloads the public `sql-pipe` 0.26.0 and 0.27.0 amd64 `.deb` files from their GitHub releases into `$APT_E2E_DEBS` (default `$TMPDIR/apt-test`). It checks each file against the release `sha256sums.txt` and against a pinned SHA-256, and fails on mismatch.

- `scripts/e2e-apt-docker.sh` repeats the sql-pipe scenario in `debian:stable-slim` (install 0.26.0, upgrade to 0.27.0, refuse downgrade, tampered release, unsigned index, altered pool file). Needs Docker and the `.deb` files; CI runs it (job `apt-e2e`).
- `scripts/e2e-shadow-docker.sh` runs shadow mode in the same image: builds a live site, a ghoten candidate from the state (ghoten `.deb` files are synthetic, built with `dpkg-deb`, not the public release), checks carry-forward, compare, a tampered pool file, a sql-pipe update that keeps ghoten, and a no-op.

## RPM receiver (local)

`scripts/rpm-publish.mjs` builds a signed RPM repository for one catalog entry from a verified stable release. It uses the same catalog and durable-state shape as the APT publisher (`channels.rpm`, `state/<package>/`), verifies every asset against the checksum file and the RPM header, keeps the current and previous version per package and architecture, signs each package with `rpm --addsign`, and generates signed metadata with `createrepo_c`.

```sh
GPG_KEY_ID=<key> node scripts/rpm-publish.mjs --catalog catalog/sql-pipe.json --version X.Y.Z \
```

- The site carries `packages/<x86_64|aarch64>/`, `repodata/repomd.xml.asc`, `RPM-GPG-KEY-vmvarela` and `vmvarela.repo` with `gpgcheck=1`, `repo_gpgcheck=1` and `skip_if_unavailable=0`, which dnf5 needs to treat a missing metadata signature as an error. `--base-url` defaults to the channel repository's Pages URL.
- The durable state keeps the exact release asset bytes; the site copy is signed on every publish, because a signature embeds a creation time and is not reproducible. Retention, carry-forward, noop and exit codes match the APT publisher (`2` for a refused version, `3` for a failed verification).
- Requires `rpm`, `createrepo_c` and `gpg`. Missing tools or a missing key fail the run; there is no unsigned fallback. On Debian and Ubuntu, rpm execs `gpg2`, so link it to `gpg` when that binary is absent.
- `catalog/ghoten.json` has no RPM channel: ghoten is archived, and a catalog test keeps it that way.
- `--force` rebuilds and re-signs a `noop` version. `--shadow` builds a candidate without touching the state root and is accepted for symmetry with APT, but there is no RPM comparator yet: package signatures embed a timestamp, so sites are not byte-comparable.
- Tests: `node --test test/rpm-publish.test.mjs` skips the publish cases unless those tools are installed and `scripts/fetch-e2e-rpms.sh` has placed the pinned fixtures in `$RPM_E2E_RPMS`. Set `RPM_PUBLISH_TEST_REQUIRE_TOOLS=1` to fail instead.
- `scripts/e2e-rpm-docker.sh` repeats the scenario in `fedora:latest`: publish sql-pipe, publish damas over the resulting state, `dnf install` with both signature checks, and the unsigned and downgrade refusals. Publication to `vmvarela/rpm-packages` is a separate change in that repository.

## APK receiver (local)

`scripts/apk-publish.mjs` builds a signed APK repository for one catalog entry from a verified stable release. Same catalog and durable-state shape as the other receivers (`channels.apk`, `state/<package>/`), with `x86_64` and `aarch64`.

```sh
APK_SIGNING_KEY="$(cat vmvarela.rsa)" node scripts/apk-publish.mjs --catalog catalog/sql-pipe.json --version X.Y.Z \
  --source <dir> --out <new-dir> --state <state-root> [--shadow] [--force]
```

- The site carries `<x86_64|aarch64>/<name>-<version>.apk`, `<arch>/APKINDEX.tar.gz` signed with `abuild-sign`, and `vmvarela.rsa.pub`. Clients copy that key into `/etc/apk/keys/` and then install with a plain `apk add`: producers ship unsigned packages, and Alpine trusts them through the signed index checksum, so no `--allow-untrusted` is needed.
- apk derives the package URL from the index, so the site file is `<name>-<version>.apk` while `pool/` keeps the release asset name (`<name>_<version>_<arch>.apk`).
- Requires `apk`, `abuild-sign`, `openssl` and `tar`. They ship with Alpine (`apk-tools`, `abuild`), so the tests and the e2e run in an `alpine:latest` container. A missing key is a failure, never an unsigned fallback.
- `catalog/ghoten.json` has no APK channel either: archived, kept that way by the catalog test.
- Tests: `node --test test/apk-publish.test.mjs` skips the publish cases unless those tools are installed and `scripts/fetch-e2e-apks.sh` has placed the pinned fixtures in `$APK_E2E_APKS`. Set `APK_PUBLISH_TEST_REQUIRE_TOOLS=1` to fail instead.
- `scripts/e2e-apk-docker.sh` repeats the scenario in `alpine:latest`: publish sql-pipe, publish damas over the resulting state, `apk add` both without `--allow-untrusted`, and the refusals for an unsigned index and a missing key.

## Nix receiver (local)

`scripts/nix-publish.mjs` writes `pkgs/<package>/versions.json` for the flake in `vmvarela/nix-packages`. It is the only writer of that file; the producers dispatch a release instead of pushing it.

```sh
node scripts/nix-publish.mjs --catalog catalog/sql-pipe.json --version X.Y.Z \
  --source <dir|github> --out <dir> --state <dir> [--systems a,b] [--test-subset] [--force]
```

- The output is `<dir>/pkgs/<package>/versions.json` plus `<dir>/.complete`, so the destination workflow copies the file into its checkout and commits it. There is no site, no metadata tooling and no signing: `fetchurl` checks the recorded `sha256`.
- Every asset is downloaded and hashed against the release `sha256sums.txt` first. Systems a release does not ship keep their previous version; an older release or changed bytes for the same release are refused (exit `2`), even with `--force`. The same tag again is a `noop` that writes nothing unless rebuilding is requested.
- The durable state is `state/<package>/state.json`: version, and per-system `sha256` and `url`. No pool and no retention, because one JSON file cannot reference two versions.
- Tests: `node --test test/nix-publish.test.mjs` runs everywhere (synthetic fixtures, standard library only). One real run against a published release: `--source github`.

## Scoop receiver (local)

`scripts/scoop-publish.mjs` regenerates `bucket/<package>.json` in `vmvarela/scoop-bucket` from a verified stable release, using the same state shape as the Nix receiver (`channels.scoop`, `state/<package>/`).

```sh
node scripts/scoop-publish.mjs --catalog catalog/sql-pipe.json --version X.Y.Z \
  --source <dir> --out <new-dir> --state <state-root> [--arches 64bit,32bit,arm64] [--force]
```

- The manifest keeps the shape the producers wrote: same key order, four-space indent, `#/<package>.exe` URL fragment, `checkver: github` and the `autoupdate` block. That is what makes the writer swap invisible to `scoop install`.
- `description` and `license` come from the catalog channel, so package metadata stays in one file.
- Windows assets carry no version in the name, so each architecture's URL uses the version recorded for that architecture: a release that omits one architecture keeps the previous version and URL for it.
- No pool and no signing: a bucket trusts its repository, and the manifest hash protects the download. `--force` rewrites the manifest of a noop version, never bypassing downgrade or same-version hash checks.
- Tests: `node --test test/scoop-publish.test.mjs` runs without external tools.

CI (`.github/workflows/ci.yml`): syntax checks, catalog tests and validation, publisher tests with `APT_PUBLISH_TEST_REQUIRE_TOOLS=1`, and the APT Docker e2e on one job, plus the RPM publisher tests and Docker e2e on another, the APK publisher tests and Docker e2e in an Alpine job, and the Nix receiver tests in the validate job. All have read-only permissions and no secrets.

Remaining:

- Every receiver pins this repository with `PACKAGE_DISTRIBUTION_SHA`. After a catalog or publisher change merges here, bump each receiver's pin to the merge commit before the new entry can be dispatched; keep the pins full SHAs, never a branch.
- Durable state lives in `vmvarela/apt-packages`, not here. Its migration, the shadow workflow there, cutover and the dispatch change are separate later PRs, pending approval.
- The publish step is a TOCTOU window between reading the state and writing: no regression test yet.
- `--source github` is not exercised against the live API.
- The real ghoten `.deb` files are not exercised by the e2e; the public release names were checked (`ghoten_1.13.1_{amd64,arm64}.deb`, `sha256sums.txt`).

## Native npm, PyPI and OCI distribution

Native applications already publish their executables and checksum file to GitHub.
The catalog's optional `npm`, `pypi` and `oci` channels define package names,
metadata and the mapping from target platform to immutable release asset.
The executable name is `project`. Only platforms listed by the catalog are
packaged; a missing or altered asset aborts before staging.

```sh
node scripts/native-package.mjs --catalog catalog/sql-pipe.json --channel npm \
  --version X.Y.Z --source github --license /path/to/producer/LICENSE --out /tmp/npm-pkg
node scripts/native-package.mjs --catalog catalog/sql-pipe.json --channel pypi \
  --version X.Y.Z --source github --license /path/to/producer/LICENSE --out /tmp/wheels
node scripts/native-package.mjs --catalog catalog/sql-pipe.json --channel oci \
  --version X.Y.Z --source github --license /path/to/producer/LICENSE --out /tmp/image
```

Projects that need to distribute additional notices, source code or relinking
material can configure the optional top-level `native_files` mapping:

- `licenses`: supplemental license and notice assets.
- `common`: shared companion assets for every packaged executable.
- `by_asset`: companion assets keyed by the exact binary asset name or
  template used in the native channels. If configured, every native binary
  must have an entry.

All names must be safe flat release asset names. Every configured file must
be present and match the release checksums before staging starts. npm carries
the union in `support/`; each wheel uses its `.dist-info/licenses/` and
`share/<project>/`; each OCI platform copies its files to
`/usr/share/native-package/`. The producer remains responsible for complete
and accurate source, notices, license terms and relinking instructions. See
`catalog/smbwebclient.json` for a statically linked dependency example.

### Stable and testing tracks

Stable versions (`X.Y.Z`) continue to use the configured distribution channels.
Testing is opt-in via the catalog's top-level `"testing": ["oci"]`. Published
GitHub prereleases with versions `X.Y.Z-alpha.N`, `X.Y.Z-beta.N` or `X.Y.Z-rc.N`
are eligible only for listed destinations. The OCI action skips unconfigured
testing releases without downloading assets or publishing anything; other
receivers still reject prereleases. GitHub's prerelease flag must agree with
the version, and drafts are never eligible.

Both OCI tracks use the same asset verification, build and smoke test.
Testing images receive only their exact version tag (for example
`4.0.0-rc.3`); they never update `latest`. A stable release can update
`latest` only if GitHub selects it as the latest stable release.
No separate preview pipeline or repository is required.

The PyPI packager needs Python and `wheel==0.48.0`; no project-specific
Python wrapper is required. OCI contexts use the shared scratch Dockerfile.
The `--source <dir>` option uses a locally downloaded release and its
checksum file. No channel publishes as part of staging.

Project workflows call the shared composite action with a full commit SHA,
after the GitHub release has been verified and published:

```yaml
- uses: vmvarela/package-distribution/.github/actions/prepare-native@FULL_COMMIT_SHA
  with:
    project: sql-pipe
    channel: pypi
    version: ${{ github.ref_name }}
    out: wheels
```

The producer preserves the original Trusted Publishing identity: its npm
job publishes the staged directory and its PyPI job publishes the wheels
with the same OIDC workflow and environment. OCI uses the caller's
`GITHUB_TOKEN` (`contents: read`, `packages: write`) when the action is
called with `channel: oci` and `publish-oci: 'true'`. The package must be
public before anonymous installation can be advertised. This keeps
credentials and publication permissions in the respective producer, with
catalog, verification, package creation and OCI publication code here.

The `smoke-wheel` action exercises installation of a wheel containing the
producer's CI binary without a registry or publish token; it does not have
release companions, which are covered separately by the native-package tests. The central CI
also verifies real release assets, tests the OCI image and rejects tampering.

Existing external-repository receivers (APT, RPM, APK, Nix and Scoop) keep
their independent dispatch architecture. No migration of those receivers or
their state is included in this change.
