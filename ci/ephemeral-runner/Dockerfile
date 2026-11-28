FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG ACTIONS_RUNNER_VERSION=2.338.2
ARG ACTIONS_RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
ARG ANDROID_COMMANDLINE_TOOLS_VERSION=15859902
ARG ANDROID_COMMANDLINE_TOOLS_SHA256=4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583

ENV DEBIAN_FRONTEND=noninteractive \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    RUNNER_HOME=/opt/actions-runner

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates curl git gh jq unzip zip xz-utils zstd \
       python3 python3-pip python3-venv \
       libicu74 libssl3t64 libkrb5-3 zlib1g liblttng-ust1 \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash runner \
    && install -d -o runner -g runner "${RUNNER_HOME}" "${ANDROID_HOME}" "${ANDROID_HOME}/cmdline-tools" /tmp/android-cli \
    && curl -fsSL \
       "https://github.com/actions/runner/releases/download/v${ACTIONS_RUNNER_VERSION}/actions-runner-linux-x64-${ACTIONS_RUNNER_VERSION}.tar.gz" \
       -o /tmp/actions-runner.tar.gz \
    && echo "${ACTIONS_RUNNER_SHA256}  /tmp/actions-runner.tar.gz" | sha256sum -c -

RUN curl -fsSL \
       "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_COMMANDLINE_TOOLS_VERSION}_latest.zip" \
       -o /tmp/android-commandline-tools.zip \
    && echo "${ANDROID_COMMANDLINE_TOOLS_SHA256}  /tmp/android-commandline-tools.zip" | sha256sum -c - \
    && chown runner:runner /tmp/actions-runner.tar.gz /tmp/android-commandline-tools.zip

USER runner
RUN tar -xzf /tmp/actions-runner.tar.gz -C "${RUNNER_HOME}" \
    && rm /tmp/actions-runner.tar.gz \
    && unzip -q /tmp/android-commandline-tools.zip -d /tmp/android-cli \
    && mv /tmp/android-cli/cmdline-tools "${ANDROID_HOME}/cmdline-tools/latest" \
    && rm -rf /tmp/android-cli /tmp/android-commandline-tools.zip

COPY --chmod=755 entrypoint.sh /usr/local/bin/pdao-runner-entrypoint

WORKDIR /opt/actions-runner
ENTRYPOINT ["/usr/local/bin/pdao-runner-entrypoint"]
