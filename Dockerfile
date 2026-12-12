FROM --platform=$BUILDPLATFORM node:24-bookworm AS native_web_library
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY native-ui/build.sh native-ui/prepare-styles.py /opt/native-ui/
RUN sh /opt/native-ui/build.sh /build prepare
COPY native-ui/ /opt/native-ui/
COPY server/parent-citation-fields.js server/merge-fields.js server/web-schema.json server/citation-title.js /opt/server/
RUN sh /opt/native-ui/build.sh /build bundle

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-fitz ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY LICENSE ./LICENSE
COPY server/ ./server/
COPY scripts/ ./scripts/
COPY --from=native_web_library /build/build/static/web-library/ /app/public/static/web-library/
ENV NODE_ENV=production APP_DATA=/data TOKEN_FILE=/run/secrets/library-token BIND_HOST=0.0.0.0
ENV TRANSLATION_SERVER_URL=http://translation:1969
RUN install -d -m 0700 -o node -g node /data
USER node
EXPOSE 8080
CMD ["node", "server/http.ts"]
