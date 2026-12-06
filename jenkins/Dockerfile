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
    nodejs \
    docker-workflow \
    docker-plugin \
    pipeline-utility-steps \
    credentials \
    blueocean

USER root