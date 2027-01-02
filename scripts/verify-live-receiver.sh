#!/usr/bin/env bash
# Install the deployed package using the native manager and its signature checks.
set -euo pipefail
[[ "${PACKAGE:?}" =~ ^[a-zA-Z0-9][a-zA-Z0-9._+-]*$ ]]
[[ "${VERSION:?}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "${BASE_URL:?}" =~ ^https:// ]] 
BASE_URL="${BASE_URL%/}"
export BASE_URL
case "${1:?}" in
  apt)
    docker run --rm -e BASE_URL -e PACKAGE -e VERSION debian:trixie-slim bash -ec '
      set -o pipefail
      set -o pipefail
      apt-get update -qq
      apt-get install -y --no-install-recommends ca-certificates curl
      keyring=/etc/apt/keyrings/distribution.asc
      source=/etc/apt/sources.list.d/distribution.list
      install -d -m 0755 /etc/apt/keyrings
      curl -fsSL "$BASE_URL/key.gpg" -o "$keyring"
      chmod 0644 "$keyring"
      printf "deb [signed-by=%s] %s stable main\n" "$keyring" "$BASE_URL" > "$source"
      options=(-o "Dir::Etc::sourcelist=$source" -o Dir::Etc::sourceparts=-)
      for attempt in 1 2 3; do
        if apt-get "${options[@]}" -o APT::Update::Error-Mode=any update -qq &&
           apt-cache "${options[@]}" policy "$PACKAGE" | grep -Eq "Candidate: $VERSION$"; then break; fi
        test "$attempt" -lt 3
        sleep 10
      done
      apt-get "${options[@]}" install -y --no-install-recommends "$PACKAGE=$VERSION"
      test "$(dpkg-query -W -f "\${Version}.\${Architecture}" "$PACKAGE")" = "$VERSION.amd64"
    '
    ;;
  rpm)
    docker run --rm -e BASE_URL -e PACKAGE -e VERSION fedora:44 bash -ec '
      set -o pipefail
      set -o pipefail
      repo=/etc/yum.repos.d/distribution.repo
      curl -fsSL "$BASE_URL/vmvarela.repo" -o "$repo"
      grep -Fxq "gpgcheck=1" "$repo"
      grep -Fxq "repo_gpgcheck=1" "$repo"
      grep -Fxq "skip_if_unavailable=0" "$repo"
      for attempt in 1 2 3; do
        if dnf -y --refresh --repo=vmvarela repoquery --available --queryformat "%{version}\n" "$PACKAGE" | grep -Fxq "$VERSION"; then break; fi
        test "$attempt" -lt 3
        sleep 10
      done
      dnf -y --repo=vmvarela install "$PACKAGE-$VERSION"
      test "$(rpm -q --qf "%{VERSION}.%{ARCH}" "$PACKAGE")" = "$VERSION.x86_64"
    '
    ;;
  apk)
    docker run --rm -e BASE_URL -e PACKAGE -e VERSION alpine:3.24 sh -ec '
      set -o pipefail
      repos="$(mktemp)"
      wget -qO /etc/apk/keys/vmvarela.rsa.pub "$BASE_URL/vmvarela.rsa.pub"
      printf "%s\n" "$BASE_URL" > "$repos"
      for attempt in 1 2 3; do
        if apk --repositories-file "$repos" update &&
           test "$(apk --repositories-file "$repos" search -x "$PACKAGE")" = "$PACKAGE-$VERSION"; then break; fi
        test "$attempt" -lt 3
        sleep 10
      done
      apk --repositories-file "$repos" add "$PACKAGE=$VERSION"
      apk list --manifest --installed | grep -Fx "$PACKAGE $VERSION"
    '
    ;;
  *) exit 1 ;;
esac

