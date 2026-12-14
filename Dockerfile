FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./web
RUN npm run build

FROM golang:1.26-alpine AS build
RUN apk add --no-cache gcc musl-dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web/assets.go ./web/assets.go
COPY --from=web /src/web/public ./web/public
ARG RECLAIM_REVISION
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w -X main.revision=${RECLAIM_REVISION}" -o /out/reclaim ./cmd/reclaim

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tesseract-ocr tesseract-ocr-data-deu tesseract-ocr-data-eng \
    && addgroup -g 10001 reclaim \
    && adduser -D -H -u 10001 -G reclaim reclaim \
    && mkdir -p /data && chown reclaim:reclaim /data && chmod 700 /data
COPY --from=build /out/reclaim /usr/local/bin/reclaim
USER 10001:10001
ENV RECLAIM_ADDR=:7575 RECLAIM_DATA=/data TZ=Europe/Berlin
VOLUME ["/data"]
EXPOSE 7575
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
    CMD wget -q -O /dev/null http://127.0.0.1:7575/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/reclaim"]
