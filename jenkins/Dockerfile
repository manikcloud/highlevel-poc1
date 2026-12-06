FROM jenkins/jenkins:lts

USER root

RUN apt-get update && apt-get install -y \
    docker.io \
    curl \
    xz-utils \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-arm64.tar.xz -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node -v && npm -v
    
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
    slack

USER root