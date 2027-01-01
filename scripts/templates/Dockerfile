FROM --platform=$BUILDPLATFORM alpine:3.23 AS certificates
RUN apk add --no-cache ca-certificates && mkdir -p /runtime-tmp && chmod 1777 /runtime-tmp

FROM scratch
ARG TARGETARCH
COPY binaries/${TARGETARCH}/ /usr/local/bin/
COPY --from=certificates /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY support/${TARGETARCH}/ /
COPY --from=certificates --chmod=1777 /runtime-tmp/ /tmp/
WORKDIR /tmp
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/entrypoint"]
