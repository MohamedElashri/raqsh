FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS dependencies
WORKDIR /opt/raqsh
RUN npm install --ignore-scripts --global pnpm@11.17.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/desktop/package.json apps/desktop/package.json
COPY services/licensing/package.json services/licensing/package.json
RUN pnpm --filter raqsh-licensing install --prod --frozen-lockfile --ignore-scripts

FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
WORKDIR /opt/raqsh
ENV NODE_ENV=production \
    RAQSH_LICENCE_BIND=0.0.0.0 \
    RAQSH_LICENCE_DB=/var/lib/raqsh-licensing/licences.sqlite \
    PORT=8342
RUN install -d -o node -g node -m 0700 /var/lib/raqsh-licensing
COPY --from=dependencies /opt/raqsh/node_modules ./node_modules
COPY --from=dependencies /opt/raqsh/services/licensing/node_modules ./services/licensing/node_modules
COPY branding/brand.json ./branding/brand.json
COPY services/licensing/*.mjs ./services/licensing/
USER node
EXPOSE 8342
VOLUME ["/var/lib/raqsh-licensing"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "const response = await fetch(`http://127.0.0.1:${process.env.PORT}/health`); if (!response.ok) process.exit(1)"]
CMD ["node", "services/licensing/server.mjs"]
