FROM node:18-alpine

# ffmpeg lines up everyone's recordings and makes the finished episode.
RUN apk add --no-cache ffmpeg

WORKDIR /app

# Copy package files from server directory
COPY server/package*.json ./

# Install dependencies
RUN npm install

# Copy station manifest files from project root
COPY station-manifest*.json ../

# Copy application code from server directory, and the studio itself
COPY server/ .
COPY web/ /web/

# Expose signaling server port
EXPOSE 6736

# Health check (uses HTTP endpoint)
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:6736/health || exit 1

# Run as non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup \
  && mkdir -p /data && chown appuser:appgroup /data
USER appuser

# Recordings, episodes and the station's keys. Mount a volume to keep them.
ENV DATA_DIR=/data
VOLUME /data

# Start signaling server
CMD ["node", "server.js"]
