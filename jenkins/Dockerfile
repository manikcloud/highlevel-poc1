FROM jenkins/jenkins:lts

USER root

RUN apt-get update && apt-get install -y \
    docker.io \
    curl \
    xz-utils \
    python3-venv \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-arm64.tar.xz -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node -v && npm -v
# Docker Compose v2 plugin — Deploy to Test stage needs `docker compose`.
# docker.io alone does not ship the compose plugin.
RUN mkdir -p /usr/local/lib/docker/cli-plugins \
    && curl -fsSL https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-aarch64 \
      -o /usr/local/lib/docker/cli-plugins/docker-compose \
    && chmod +x /usr/local/lib/docker/cli-plugins/docker-compose \
    && docker compose version
# Docker Buildx plugin — Compose v5 needs buildx to build images.
RUN mkdir -p /usr/local/lib/docker/cli-plugins \
    && curl -fsSL https://github.com/docker/buildx/releases/download/v0.39.1/buildx-v0.39.1.linux-arm64 \
      -o /usr/local/lib/docker/cli-plugins/docker-buildx \
    && chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx \
    && docker buildx version
            
ARG SEMGREP_VERSION=1.168.0
RUN python3 -m venv /opt/semgrep \
    && /opt/semgrep/bin/pip install --no-cache-dir "semgrep==${SEMGREP_VERSION}"
ENV PATH="/opt/semgrep/bin:${PATH}"

COPY --from=ghcr.io/gitleaks/gitleaks:v8.30.1 /usr/bin/gitleaks /usr/local/bin/gitleaks

RUN jenkins-plugin-cli --plugins \
    git \
    github \
    github-branch-source \
    nodejs \
    docker-workflow \
    docker-plugin \
    pipeline-utility-steps \
    pipeline-stage-view \
    pipeline-dora-metrics:65.vd3d7fedf5339 \
    workflow-aggregator \
    credentials \
    blueocean \
    junit \
    jacoco \
    cobertura \
    test-results-analyzer \
    warnings-ng \
    sonar \
    email-ext \
    htmlpublisher \
    slack

USER root