# Two images: `app` (also used by the `sandbox` service) and `validator`. See compose.yaml and README.md.
FROM oven/bun:1.4.5 AS app
# The version this was tested with; its login comes from CLAUDE_CODE_OAUTH_TOKEN at run time, never from the image.
ENV BUN_INSTALL_GLOBAL_DIR=/opt/claude BUN_INSTALL_BIN=/usr/local/bin
RUN bun add -g @anthropic-ai/claude-code@2.1.352
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
# Created here so that new volumes belong to the app's user (the sandbox's socket folder: only root writes, its group may enter).
RUN mkdir -p /home/bun/.fhir/packages && chown -R bun:bun /home/bun && install -d -o root -g bun -m 0750 /sandbox
ENV FBV_CONTAINER=1 BIND_HOST=0.0.0.0 SANDBOX_SOCKET=/sandbox/run.sock DISABLE_AUTOUPDATER=1
# Defaults that docker.env can change: where this process finds Aidbox, and where the user's browser does.
ENV AIDBOX_URL=http://host.docker.internal:8080 AIDBOX_PUBLIC_URL=http://localhost:8080
USER bun
CMD ["bun", "run", "src/server.ts"]

FROM eclipse-temurin:25-jre AS validator
ADD --chmod=0644 --checksum=sha256:ffbde7e60e6a949a0bc6f73461732f06f47fad96e2df13bd95094c83e5143e37 https://github.com/hapifhir/org.hl7.fhir.core/releases/download/7.0.10/validator_cli.jar /opt/validator_cli.jar
# User 1000 ("ubuntu") comes with the base image; the same number as the app's, since they share the package cache.
RUN install -d -o ubuntu -g ubuntu /home/ubuntu/.fhir /home/ubuntu/.fhir/packages
USER ubuntu
WORKDIR /home/ubuntu
COPY scenarios/chile/ig /opt/chile-ig
# It listens on 127.0.0.1 only, as outside a container: with network access it refuses IGs given as a path.
CMD ["java", "-jar", "/opt/validator_cli.jar", "server", "8099", "-version", "4.0.1", "-ig", "hl7.fhir.us.core#9.0.0", "-ig", "/opt/chile-ig", "-tx", "https://tx.health-samurai.io/fhir"]
