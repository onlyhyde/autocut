# ============================================================
# Stage 1: build
# ============================================================
FROM node:22-alpine AS build

WORKDIR /app

# Copy manifests first for layer-cache efficiency
COPY package.json package-lock.json* ./

# Install all dependencies (including devDependencies for build)
RUN npm ci --ignore-scripts

# Copy source and config
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
COPY drizzle/ ./drizzle/

# Compile TypeScript
RUN npm run build

# ============================================================
# Stage 2: production
# ============================================================
FROM node:22-alpine AS production

# Install FFmpeg and tini (signal-handling init)
RUN apk add --no-cache ffmpeg tini

WORKDIR /app

# Create non-root user and group
RUN addgroup -S autocut && adduser -S autocut -G autocut

# Copy manifests and install production dependencies only
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy compiled output from build stage
COPY --from=build /app/dist ./dist

# Transfer ownership to non-root user
RUN chown -R autocut:autocut /app

USER autocut

EXPOSE 3000

# Liveness probe: hit the /health endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Use tini as PID 1 to handle signals correctly
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/src/main.js"]
